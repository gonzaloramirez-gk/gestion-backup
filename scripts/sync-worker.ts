/**
 * Sync worker (VPS/Dokploy) — reemplaza el cron de sync de Vercel/GitHub Actions.
 *
 * Corre cada SYNC_INTERVAL_MS (default 5 min) SOLO dentro de la ventana
 * laboral argentina (isWorkTime: lun-vie 09:00–18:00, sáb-dom 09:00–13:00
 * America/Argentina/Buenos_Aires):
 *   1. pipeline de planillas (syncAllTaskSheets),
 *   2. sync de entregas de iniciativas Supabase → Turso (syncAllInitiatives,
 *      best-effort: nunca rompe el tick),
 * y 1 vez por día dentro de la ventana: rollover de objetivos (a partir de
 * las 11:00 UTC, weekend skip como el cron de Vercel), refresh de meetings
 * cada 20 min (`MEETING_REFRESH_MINUTES`, default 20) y refresh diario de
 * feriados (si toca fuera de ventana, corren cuando la ventana abre — no se
 * marcan como hechos).
 * Además, sync automático de guardias de finde (mar/mié 9 y 16, jue 9 y 10
 * ART; 1 scan por banda horaria exacta): scanWeekendPolls con force para
 * last-write-wins y lee SOLO el canal general. La decisión de guardias es los
 * jueves y el último tick automático es el jueves 10:00 ART: después de esa
 * hora no hay más sync automático (el re-escaneo manual con force sigue
 * disponible). La cola manual
 * weekend_sync_requests (botón "Pedir sync" de /guardias, Vercel solo
 * encola) se consume en cada tick con force, sin ventana: es el ÚNICO
 * camino manual y el único que habla con Slack junto al automático.
 * Fuera de ventana: NINGÚN trabajo de sync y NINGUNA notificación
 * (early-return antes de notificar; kill-switch NOTIFICATIONS_ENABLED
 * también respetado).
 *
 * Uso:
 *   npx tsx scripts/sync-worker.ts            # daemon (Docker/Dokploy)
 *   npx tsx scripts/sync-worker.ts --once     # una corrida y sale (test)
 *
 * Env requeridas:
 *   TURSO_DATABASE_URL
 *   TURSO_AUTH_TOKEN
 * (el worker escribe en el MISMO Turso/libsql que lee la app — Vercel no
 * interviene en el sync; no hay nueva ruta de BD)
 *
 * Env requeridas solo para el sync Supabase (sin ellas ese paso se saltea
 *   con warn — dev local sin Supabase):
 *   SUPABASE_URL                (https://xxx.supabase.co, sin barra final)
 *   SUPABASE_SERVICE_ROLE_KEY   (server-only, nunca al client)
 *
 * Además expone un intake lateral node:http (sin deps) para la ingesta async
 * de planillas: POST /ingest/sheets encola (202 rápido) y el drain consume
 * vía ingestSheetPush — saca el pesado de Vercel. El push sólo INSERTA y
 * encola las fechas tocadas (092); el mismo tick corre `drainRecomputeQueue`,
 * un `recomputeTaskSheetDates` por tarea con la unión de las fechas
 * pendientes. Puerto por INGEST_PORT o PORT (default 3001).
 * Ver lib/services/ingest-intake.ts.
 *
 * Env opcionales:
 *   SYNC_INTERVAL_MS      (default 300000)
 *   MEETING_REFRESH_MINUTES (default 20 — tick de reuniones de Calendar)
 *   NOTIFICATIONS_ENABLED (default true — misma regla que la app)
 *   SHEET_PULL_DISABLED_IDS    (coma-separado de task ids con pull CSV
 *     desactivado — push-only, ej. M6; esas tareas se saltean en el tick con
 *     log "pull deshabilitado (push)" y cuentan como skipped, no failed)
 *   SHEET_PULL_DISABLED_TITLES (fallback por título exacto, coma-separado)
 *   INGEST_PORT / PORT          (intake lateral de ingesta, default 3001)
 *   INGEST_POLL_MS              (drain de la cola de ingesta, default 15000)
 *   SHEETS_INGEST_SECRET        (mismo valor que en Vercel; sin él el intake
 *     responde 500 CONFIG — el resto del worker sigue funcionando)
 *
 * El intake lateral SÍ expone HTTP (default 3001): solo /ingest/sheets,
 * /ingest/status y /health. El resto del worker solo necesita salida a
 * internet (Turso + Google Sheets + Supabase).
 */
import { recomputeForMeetingChanges, rolloverDailyGoals, syncAllTaskSheets } from "../lib/services/task-sheets"
import { syncAllInitiatives } from "../lib/services/supabase-sync"
import { detectAccumulatedBache } from "../lib/services/bache-accumulated"
import { detectSupabaseLongGaps } from "../lib/services/seguimiento"
import { notificationsEnabled } from "../lib/services/notifications"
import { detectMeetingsNow, isMeetingRefreshDue, meetingRefreshIntervalMs, meetingRefreshMinutes, refreshAllMeetings } from "../lib/services/google-meetings"
import { listMembersGlobalWithPerson } from "../lib/db/repos/members"
import { refreshHolidaysIfStale } from "../lib/services/holidays"
import { refreshPeopleForceIfStale } from "../lib/services/peopleforce"
import {
  isWeekendScanWindow,
  postWeekendPollToSlack,
  scanWeekendPolls,
} from "../lib/services/slack-weekend-poll"
import {
  claimNextWeekendSyncRequest,
  completeWeekendSyncRequest,
} from "../lib/db/repos/weekend"
import { isDailyGuardiaDue, runDailyGuardiaForDate } from "../lib/services/daily-guardia"
import { claimNextIngestJobExcluding, oldestPendingIngestAgeSeconds, reclaimStaleIngestJobs } from "../lib/db/repos/ingest-jobs"
import { runCaptchaTick } from "../lib/services/captcha-sync"
import { runCaptchaPendingCheck, runCaptchaRankingPostIfDue } from "../lib/services/captcha-slack-bot"
import { countRecomputeDates } from "../lib/db/repos/task-recompute-queue"
import { drainIngestLaneFromJob, drainRecomputeQueue, resolveIngestPort, startIngestServer } from "../lib/services/ingest-intake"
import { drainManualLoadsSync } from "../lib/services/manual-loads-sync"
import { isWorkDay, isWorkTime, toArgDate, toArgHour, todayISO } from "../lib/domain/date"
import { captchaBackoffMaxMs, captchaBackoffMs, captchaSyncIntervalMs } from "../lib/domain/captcha"

const SYNC_INTERVAL_MS = Number(process.env.SYNC_INTERVAL_MS ?? 300_000)
const INGEST_POLL_MS = Number(process.env.INGEST_POLL_MS ?? 15_000)
/** Tick de captcha (default 2 min): solo corre si hay token del día cargado. */
const CAPTCHA_SYNC_INTERVAL_MS = captchaSyncIntervalMs(process.env.CAPTCHA_SYNC_MINUTES)
/** Tope del backoff exponencial ante 429 (default 10 min). */
const CAPTCHA_BACKOFF_MAX_MS = captchaBackoffMaxMs(process.env.CAPTCHA_BACKOFF_MAX_MINUTES)
const ONCE = process.argv.includes("--once")

/** El rollover corría a las 11:00 UTC en Vercel (08:00 ART). */
const ROLLOVER_UTC_HOUR = 11

function log(...args: unknown[]): void {
  console.log(`[sync-worker ${new Date().toISOString()}]`, ...args)
}

/** Log del cambio de estado horario: evita spam de "skip" cada 5 min. */
let lastWorkState: "work" | "off" | null = null
function noteWorkState(now: Date): void {
  const state = isWorkTime(now) ? "work" : "off"
  if (state !== lastWorkState) {
    log(`estado horario: ${state}`)
    lastWorkState = state
  }
}

async function runSync(): Promise<void> {
  const now = new Date()
  noteWorkState(now)
  if (!isWorkTime(now)) return

  const started = Date.now()
  log("sync: arrancando")
  const results = await syncAllTaskSheets()
  const failed = results.filter((r) => !r.ok)
  const skipped = results.filter((r) => r.skipped)
  log(
    `sync: ${results.length} tareas, ${failed.length} fallaron, ${skipped.length} con pull deshabilitado (${Date.now() - started}ms)`,
    failed.length > 0 ? failed.map((r) => `${r.taskId}: ${r.error}`) : "",
  )
}

let lastRolloverDay = ""
/** Warn de env Supabase faltante: una sola vez (sin spam cada tick). */
let warnedSupabaseEnv = false

/**
 * IDs vistos por iniciativa, VIVOS entre ticks. El set se llena con IDs del
 * payload Supabase (y checks por PK); no descarga todo el histórico al iniciar
 * el proceso. El sync conserva la BD como fuente de verdad ante reinicios.
 */
const supabaseKnownEvents = new Map<string, Set<number>>()

/**
 * Sync de entregas de iniciativas (Supabase RPC → Turso local), cada tick
 * dentro de la ventana laboral. Reusa syncAllInitiatives — NO reimplementa
 * el fetching (el incremental por iniciativa vive adentro). Best-effort:
 * NUNCA lanza (un fallo no rompe el sync de planillas ni el tick).
 */
async function runSupabaseSync(): Promise<void> {
  if (!isWorkTime(new Date())) return
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    if (!warnedSupabaseEnv) {
      warnedSupabaseEnv = true
      console.warn(
        "[sync-worker] supabase: skip (sin SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)",
      )
    }
    return
  }

  try {
    const started = Date.now()
    log("supabase: arrancando")
    const outcomes = await syncAllInitiatives({ knownEvents: supabaseKnownEvents })
    const succeeded = outcomes.filter((o) => o.ok).length
    const upserted = outcomes.reduce((n, o) => n + (o.ok ? o.upserted : 0), 0)
    log(
      `supabase: ${succeeded}/${outcomes.length} iniciativas, ${upserted} nuevas (${Date.now() - started}ms)`,
    )
    for (const outcome of outcomes) {
      if (!outcome.ok) {
        console.warn(`[sync-worker] supabase: ${outcome.schemaId} falló: ${outcome.error}`)
      }
    }
  } catch (error) {
    console.warn(
      "[sync-worker] supabase ERROR:",
      error instanceof Error ? error.message : error,
    )
  }
}

/** Throttle del chequeo de baches Supabase: 1x cada 15 min (las keys
 * idempotentes ya dedupean; no hace falta correrlo en cada tick de 5 min). */
let lastSupaGapCheckMs = 0
const SUPA_GAP_CHECK_INTERVAL_MS = 15 * 60 * 1000

/**
 * Baches largos de Supabase (espejo worker-side de los gaps de sheets):
 * corre después del sync de entregas, SOLO en ventana laboral y con el
 * kill-switch de notificaciones (mismo patrón que detectMeetingsNow).
 * Best-effort: nunca rompe el tick.
 */
async function runSupabaseGapCheckIfDue(now: Date): Promise<void> {
  if (!isWorkTime(now) || !notificationsEnabled()) return
  if (now.getTime() - lastSupaGapCheckMs < SUPA_GAP_CHECK_INTERVAL_MS) return
  lastSupaGapCheckMs = now.getTime()

  const started = Date.now()
  const notified = await detectSupabaseLongGaps()
  if (notified > 0) log(`supa-gaps: ${notified} baches largos notificados (${Date.now() - started}ms)`)
}

/** Throttle del acumulado del día: 1x cada 15 min (idempotente por persona/día). */
let lastAccumulatedCheckMs = 0
const ACCUMULATED_CHECK_INTERVAL_MS = 15 * 60 * 1000

/**
 * Bache ACUMULADO del día (40 min): misma timeline unificada que la app, corre
 * después del chequeo de gaps, SOLO en ventana laboral y con el kill-switch.
 * Best-effort: nunca rompe el tick.
 */
async function runAccumulatedBacheIfDue(now: Date): Promise<void> {
  if (!isWorkTime(now) || !notificationsEnabled()) return
  if (now.getTime() - lastAccumulatedCheckMs < ACCUMULATED_CHECK_INTERVAL_MS) return
  lastAccumulatedCheckMs = now.getTime()

  const started = Date.now()
  const notified = await detectAccumulatedBache()
  if (notified > 0) log(`bache-acc: ${notified} acumulados notificados (${Date.now() - started}ms)`)
}

async function runRolloverIfDue(now: Date): Promise<void> {
  const todayUtc = now.toISOString().slice(0, 10)
  if (lastRolloverDay === todayUtc) return
  if (now.getUTCHours() < ROLLOVER_UTC_HOUR) return
  if (!isWorkDay(now)) {
    // Misma regla que el cron de Vercel: fin de semana no se toca la hoja.
    lastRolloverDay = todayUtc
    log("rollover: skip (fin de semana)")
    return
  }
  if (!isWorkTime(now)) {
    // Fuera de ventana: NO se marca el día — corre cuando abre la ventana.
    return
  }

  const started = Date.now()
  log("rollover: arrancando")
  const { archived, created } = await rolloverDailyGoals()
  lastRolloverDay = todayUtc
  log(`rollover: ${archived} archivados, ${created} creados (${Date.now() - started}ms)`)
}

let lastMeetingRefreshMs = 0

/**
 * Refresca las reuniones de Calendar de todas las personas vinculadas, cada
 * 20 min dentro del horario laboral (`MEETING_REFRESH_MINUTES`, default 20;
 * `isWorkTime`: lun-vie 9-18 + finde 9-13 ART). El refresh sigue GLOBAL por
 * persona con token (NO por célula: el scope por célula vive en notis y
 * recompute, sin cambiar permisos). Best-effort: un fallo no rompe el tick.
 *
 * Garantía "imprevista 20min": una reunión que aparece en Calendar tarda a lo
 * sumo un tick (≈20 min) en estar en `person_meetings` y, si trae eventos
 * nuevos, fuerza el recompute de ESA fecha aunque el CSV siga idéntico
 * (el short-circuit por `sheetCsvHash` no la taparía) — el bache con reunión
 * deja de contar en sheets y plataforma en el siguiente render.
 */
async function runMeetingRefreshIfDue(now: Date): Promise<void> {
  if (!isWorkTime(now)) return
  const intervalMs = meetingRefreshIntervalMs()
  if (!isMeetingRefreshDue(lastMeetingRefreshMs, now.getTime(), intervalMs)) return
  lastMeetingRefreshMs = now.getTime()

  const started = Date.now()
  log(`meetings: refresh cada ${meetingRefreshMinutes()}min`)
  const { refreshed, linked, changedPersonIds, newEvents } = await refreshAllMeetings()
  log(`meetings: ${refreshed} personas, ${linked} con datos (${Date.now() - started}ms)`)
  if (changedPersonIds.length === 0) return
  // Visibilidad interna por célula (solo log: el refresh es global por
  // persona con token; el scope por célula sigue en notis/recompute).
  try {
    const roster = await listMembersGlobalWithPerson()
    const wanted = new Set(changedPersonIds)
    const byCelula = new Map<string, number>()
    let withoutCell = 0
    for (const member of roster) {
      if (!member.personId || !wanted.has(member.personId)) continue
      if (member.celula) byCelula.set(member.celula, (byCelula.get(member.celula) ?? 0) + 1)
      else withoutCell += 1
    }
    const cells = [...byCelula.entries()].map(([celula, n]) => `${celula}:${n}`).join(", ")
    log(
      `meetings: ${newEvents} nuevas en ${changedPersonIds.length} personas` +
        (cells ? ` por célula [${cells}]` : "") +
        (withoutCell > 0 ? ` +${withoutCell} sin célula` : ""),
    )
  } catch {
    log(`meetings: ${newEvents} nuevas en ${changedPersonIds.length} personas`)
  }
  // Recompute forzado aunque el CSV siga igual (las reuniones no vienen en
  // el CSV: sin esto el short-circuit por hash las ignoraría hasta que la
  // hoja cambie).
  try {
    const { recomputed } = await recomputeForMeetingChanges(changedPersonIds, todayISO())
    if (recomputed > 0) log(`meetings: recompute forzado en ${recomputed} tareas (CSV igual, meetings nuevas)`)
  } catch (error) {
    log("meetings-recompute ERROR:", error instanceof Error ? error.message : error)
  }
}

let lastCaptchaSyncMs = 0
/** Racha de 429 consecutivos: alimenta el backoff exponencial. */
let captchaRateLimitStreak = 0
/** Epoch ms hasta el que no se reintenta por backoff (0 = sin backoff). */
let captchaBackoffUntilMs = 0

/**
 * Tick de captcha cada `CAPTCHA_SYNC_MINUTES` (default 2): trae el JSON del
 * proveedor con los cookies del día y hace upsert solo de ids nuevos. Sin
 * token cargado en /profile no tickea (el service lo marca como no_token).
 * Ante 429 aplica backoff exponencial (base×2^n, tope configurable) y vuelve
 * a la base después del tope; el primer tick OK resetea la racha. Best-effort:
 * un fallo no rompe el tick.
 */
async function runCaptchaSyncIfDue(now: Date): Promise<void> {
  // Fuera del horario laboral (lun-vie 9-18, finde 9-13 ART): deshabilitado.
  if (!isWorkTime(now)) return
  const nowMs = now.getTime()
  if (nowMs < captchaBackoffUntilMs) return
  if (nowMs - lastCaptchaSyncMs < CAPTCHA_SYNC_INTERVAL_MS) return
  lastCaptchaSyncMs = nowMs
  const result = await runCaptchaTick(now)
  if (!result.ticked) {
    if (result.reason === "rate_limited") {
      captchaRateLimitStreak += 1
      const delayMs = captchaBackoffMs(captchaRateLimitStreak, CAPTCHA_SYNC_INTERVAL_MS, CAPTCHA_BACKOFF_MAX_MS)
      // Al llegar al tope la próxima racha arranca de nuevo en la base.
      if (delayMs >= CAPTCHA_BACKOFF_MAX_MS) captchaRateLimitStreak = 0
      captchaBackoffUntilMs = nowMs + delayMs
      log(
        `captcha: rate limited (HTTP 429) — reintento en ${Math.round(delayMs / 60_000)} min`,
      )
      return
    }
    if (result.reason !== "no_token") log(`captcha: sin tick (${result.reason}${result.detail ? ` ${result.detail}` : ""})`)
    return
  }
  captchaRateLimitStreak = 0
  captchaBackoffUntilMs = 0
  log(`captcha: +${result.inserted}/${result.fetched} (${result.artDate})`)
}

let lastCaptchaBotPendingMs = 0

/**
 * Bot de Slack de captchas. El aviso de pendientes respeta una cadencia propia
 * de 2 min (timer de 60s + guard) y el ranking se evalúa cada tick: el service
 * matchea el minuto del corte, saltea feriados y dedupea por slot en BD, así
 * que llamarlo seguido es seguro. Best-effort: un fallo no rompe el tick.
 */
async function runCaptchaBotIfDue(now: Date): Promise<void> {
  if (now.getTime() - lastCaptchaBotPendingMs >= 120_000) {
    lastCaptchaBotPendingMs = now.getTime()
    try {
      await runCaptchaPendingCheck(now)
    } catch (error) {
      log("captcha-bot pendientes ERROR:", error instanceof Error ? error.message : error)
    }
  }
  try {
    await runCaptchaRankingPostIfDue(now)
  } catch (error) {
    log("captcha-bot ranking ERROR:", error instanceof Error ? error.message : error)
  }
}

let lastHolidayRefreshDay = ""

/**
 * Cache de feriados: 1x/día ART (el chequeo del meta es barato; el refresh
 * real descarga 2026/2027 + overrides). Best-effort: la API puede fallar y
 * el service degrada a fallback sin error (VR-6).
 */
async function runHolidayRefreshIfDue(now: Date): Promise<void> {
  // Fuera de ventana: no se marca el día — corre cuando abre la ventana.
  if (!isWorkTime(now)) return
  const todayArt = toArgDate(now.toISOString())
  if (lastHolidayRefreshDay === todayArt) return
  lastHolidayRefreshDay = todayArt

  const started = Date.now()
  const { fetched, source } = await refreshHolidaysIfStale()
  if (fetched) log(`holidays: refresh desde ${source} (${Date.now() - started}ms)`)
}

let lastPeopleForceRefreshDay = ""

/**
 * Sync automático de guardias de finde: mar/mié 9 y 16, jue 9 y 10 ART (la
 * decisión es los jueves; el último tick es el jueves 10:00). El worker hace
 * tick cada 5 min: el slot día|hora garantiza 1 scan por banda horaria exacta
 * — el jueves 9 y el jueves 10 son bandas distintas y corren como dos reads
 * separados. Usa force:true para que la última decisión sobrescriba (replace
 * total de reacciones, nunca append); fuera de ventana no hace nada. Lee SOLO
 * el canal general de Slack. Best-effort: nunca rompe el tick.
 */
let lastWeekendSyncSlot = ""
let lastDailyGuardiaDate = ""

function weekendSyncSlot(now: Date): string | null {
  if (!isWeekendScanWindow(now)) return null
  const day = toArgDate(now.toISOString())
  return `${day}|${toArgHour(now)}`
}

async function runWeekendPollSyncIfDue(now: Date): Promise<void> {
  const slot = weekendSyncSlot(now)
  if (!slot) return
  if (slot === lastWeekendSyncSlot) return
  lastWeekendSyncSlot = slot
  try {
    const summary = await scanWeekendPolls({ force: true, now })
    log(`weekend-poll: slot ${slot} ${summary.ok}/${summary.channels} canal · ${summary.reactionsStored} reacciones`)
  } catch (error) {
    // Sin marcar el slot: reintenta en el próximo tick.
    lastWeekendSyncSlot = ""
    log("weekend-poll ERROR:", error instanceof Error ? error.message : error)
  }
}

/**
 * Parte diario de guardia: UN SOLO intento normal por día hábil, dentro del
 * minuto 08:59 ART (el timer dedicado de 60s garantiza que algún tick caiga
 * en ese minuto). Única excepción: si falla la API del dato, ese run no
 * postea y el próximo tick postea sin dato (máximo 2 runs y 1 solo mensaje
 * por día). El día se marca en todos los demás casos para que ningún otro
 * tick toque la feature. Si el proceso muere a mitad de corrida, al
 * reiniciar la fila `pending` permite retomar sin duplicar un post enviado.
 */
async function runDailyGuardiaIfDue(now: Date): Promise<void> {
  const { due, artDate } = isDailyGuardiaDue(now, lastDailyGuardiaDate)
  if (!due) return
  try {
    const result = await runDailyGuardiaForDate(artDate)
    // "retry" = falló el dato: el próximo tick postea sin dato. Todo lo
    // demás (posted / already-posted / skipped / error) cierra el día.
    if (result.status !== "retry") lastDailyGuardiaDate = artDate
    log(
      `daily-guardia: ${artDate} ${result.status}${
        result.status === "posted" ? ` ts=${result.ts}` : ""
      }${result.status === "error" || result.status === "retry" ? ` (${result.reason})` : ""}`,
    )
  } catch (error) {
    lastDailyGuardiaDate = artDate
    log("daily-guardia ERROR:", error instanceof Error ? error.message : error)
  }
}

/**
 * Cola manual de guardias (Vercel solo encola, nunca llama a Slack).
 * Corre en CADA tick sin ventana: el pedido es explícito del usuario y usa
 * force=true. Best-effort por pedido: un fallo marca error y sigue con el
 * siguiente; nunca rompe el tick.
 */
async function runWeekendSyncQueueIfDue(now: Date): Promise<void> {
  for (;;) {
    let request
    try {
      request = await claimNextWeekendSyncRequest()
    } catch (error) {
      log("weekend-queue ERROR (claim):", error instanceof Error ? error.message : error)
      return
    }
    if (!request) return
    try {
      if (request.kind === "scan") {
        const summary = await scanWeekendPolls({ force: true, now })
        await completeWeekendSyncRequest(
          request.id,
          true,
          `${summary.ok}/${summary.channels} canal · ${summary.reactionsStored} reacciones`,
        )
        log(`weekend-queue: scan ${request.id.slice(0, 8)} ${summary.ok}/${summary.channels} canal · ${summary.reactionsStored} reacciones`)
      } else {
        const payload = JSON.parse(request.payload) as {
          channelId?: string
          text?: string
        }
        const channelId = typeof payload.channelId === "string" ? payload.channelId.trim() : ""
        const text = typeof payload.text === "string" ? payload.text : ""
        if (!channelId || !text.trim()) throw new Error("Pedido de publicación inválido")
        const ts = await postWeekendPollToSlack(channelId, text)
        await completeWeekendSyncRequest(request.id, true, `publicado ${ts}`)
        log(`weekend-queue: post ${request.id.slice(0, 8)} en ${channelId} ts=${ts}`)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      try {
        await completeWeekendSyncRequest(request.id, false, message)
      } catch {
        // Best-effort: el pedido queda en running y se reintenta por antigüedad.
      }
      log(`weekend-queue ERROR (${request.kind} ${request.id.slice(0, 8)}):`, message)
    }
  }
}

/**
 * Licencias de PeopleForce: 1x/día ART (el propio service tiene su day-marker
 * en peopleforce_sync_meta; el guard de acá evita el chequeo repetido en cada
 * tick). Best-effort: sin PEOPLEFORCE_API_KEY o con fallo de fetch el service
 * degrada sin error (fail-open, REQ-2/REQ-8).
 */
async function runPeopleForceRefreshIfDue(now: Date): Promise<void> {
  if (!isWorkTime(now)) return
  const todayArt = toArgDate(now.toISOString())
  if (lastPeopleForceRefreshDay === todayArt) return
  lastPeopleForceRefreshDay = todayArt

  const started = Date.now()
  const { fetched, matched, unmatched } = await refreshPeopleForceIfStale()
  if (fetched) {
    log(`peopleforce: ${matched} licencias matcheadas, ${unmatched} sin match (${Date.now() - started}ms)`)
  }
}

/**
 * Drain de la cola async de ingesta (ver lib/services/ingest-intake.ts).
 * Pedido explícito del usuario vía push: corre SIEMPRE, sin ventana laboral
 * (decisión documentada en el intake — el push ES el schedule). Best-effort:
 * nunca rompe el tick.
 *
 * Paralelo por planilla (hasta INGEST_MAX_LANES carriles): la misma planilla
 * nunca corre en paralelo — el set in-flight la reserva en este proceso y el
 * claim atómico la bloquea a nivel BD (vale entre procesos/reinicios)—,
 * mientras planillas distintas drenan en paralelo bajo Promise.all. Cada
 * carril es ilimitado por tick (drena SU planilla hasta vaciarla). Los ticks
 * solapados solo suman carriles hasta el tope global; el resto de workers
 * (sync, supabase, meetings…) conservan su single-flight propio.
 */
const INGEST_MAX_LANES = 3
const ingestInFlightByPlanilla = new Set<string>()

async function runIngestDrainIfDue(): Promise<void> {
  if (ingestInFlightByPlanilla.size >= INGEST_MAX_LANES) return
  try {
    await reclaimStaleIngestJobs()
  } catch (error) {
    log("ingest-reclaim ERROR:", error instanceof Error ? error.message : error)
  }
  // Seeds secuenciales (sin carrera entre sí): cada claim ya excluye las
  // planillas con carril abierto + las que tienen un job running en BD.
  const lanes: Array<Promise<void>> = []
  let processed = 0
  let done = 0
  for (let i = ingestInFlightByPlanilla.size; i < INGEST_MAX_LANES; i += 1) {
    let job
    try {
      job = await claimNextIngestJobExcluding([...ingestInFlightByPlanilla])
    } catch (error) {
      log("ingest-claim ERROR:", error instanceof Error ? error.message : error)
      break
    }
    if (!job) break
    const claimed = job
    ingestInFlightByPlanilla.add(claimed.planilla)
    lanes.push(
      drainIngestLaneFromJob(claimed)
        .then((summary) => {
          processed += summary.processed
          done += summary.done
        })
        .catch((error) => {
          log("ingest ERROR:", error instanceof Error ? error.message : error)
        })
        .finally(() => {
          ingestInFlightByPlanilla.delete(claimed.planilla)
        }),
    )
  }
  if (lanes.length > 0) {
    await Promise.all(lanes)
  }
  // El drain de recompute corre DESPUÉS de los carriles, en el mismo tick: los
  // pushes de este tick ya encolaron sus fechas, así que agruparlas ahora
  // coalesce todo lo del tick en un recompute por tarea en vez de uno por job.
  const recompute = await drainRecomputeQueue().catch((error) => {
    log("ingest-recompute ERROR:", error instanceof Error ? error.message : error)
    return { tasks: 0, dates: 0, failed: 0 }
  })
  // Resumen por tick con la edad del pending más viejo: la latencia de la
  // ingesta se ve en el log sin tocar la UI (durante el incidente 2026-10-01
  // sólo se veía `pending` — un número que no distingue encolado de colgado).
  const pendingOldest = await oldestPendingIngestAgeSeconds().catch(() => null)
  const dirtyDates = await countRecomputeDates().catch(() => -1)
  if (processed > 0 || recompute.tasks > 0 || recompute.failed > 0 || pendingOldest !== null) {
    log(
      `ingest: ${done}/${processed} jobs ok (${lanes.length} carriles) | ` +
        `recompute ${recompute.tasks} tareas / ${recompute.dates} fechas` +
        (recompute.failed > 0 ? ` / ${recompute.failed} fallidas` : "") +
        ` | pending más viejo ${pendingOldest === null ? "-" : `${pendingOldest}s`}` +
        ` | fechas sucias restantes ${dirtyDates}`,
    )
  }
}

/**
 * Drain del outbox de cargas manuales → hoja `Events` (migración 113).
 *
 * Tres decisiones que no son obvias:
 *  - TIMER PROPIO, no el tick de 5 min. La carga se hace al terminar el día
 *    (~18:00 ART), justo cuando `isWorkTime` cierra la ventana: colgarla del
 *    tick la dejaría pendiente hasta las 09:00 del día siguiente.
 *  - SIN gate de ventana: si entra 18:05, tiene que salir ya.
 *  - Single-flight: Google puede tardar más que el intervalo; un drain
 *    solapado reclamaría otra fila. La reubicación por `client_event_id` evita
 *    el duplicado en la hoja, pero el solape se evita igual.
 * Best-effort: nunca rompe el proceso.
 */
/** Env inválida no mata el worker (también hace el sync de planillas): fallback. */
const MANUAL_LOADS_POLL_MS_RAW = Number(process.env.MANUAL_LOADS_POLL_MS ?? 30_000)
const MANUAL_LOADS_POLL_MS =
  Number.isFinite(MANUAL_LOADS_POLL_MS_RAW) && MANUAL_LOADS_POLL_MS_RAW > 0 ? MANUAL_LOADS_POLL_MS_RAW : 30_000
let manualLoadsInFlight = false

async function runManualLoadsDrainIfDue(): Promise<void> {
  if (manualLoadsInFlight) return
  manualLoadsInFlight = true
  try {
    const summary = await drainManualLoadsSync()
    // Config faltante (deploy sin env) no es un error de datos: no quemamos
    // reintentos, solo lo dejamos visible en el log.
    if (summary.error) log("manual-loads CONFIG:", summary.error)
  } catch (error) {
    log("manual-loads ERROR:", error instanceof Error ? error.message : error)
  } finally {
    manualLoadsInFlight = false
  }
}

/**
 * Guard anti-solape: el sync de planillas (~9k filas) puede tardar más que
 * SYNC_INTERVAL_MS en una red lenta — sin esto dos ticks correrían el
 * pipeline en paralelo (doble carga a Sheets/Turso y notificaciones
 * duplicadas en la ventana). El tick solapado se saltea con log.
 */
let tickInFlight = false

async function tick(): Promise<void> {
  if (tickInFlight) {
    log("tick: skip (anterior en curso)")
    return
  }
  tickInFlight = true
  try {
    await runTick()
  } finally {
    tickInFlight = false
  }
}

async function runTick(): Promise<void> {
  try {
    await runSync()
  } catch (error) {
    log("sync ERROR:", error instanceof Error ? error.message : error)
  }
  try {
    await runSupabaseSync()
  } catch (error) {
    log("supabase ERROR:", error instanceof Error ? error.message : error)
  }
  try {
    await runSupabaseGapCheckIfDue(new Date())
  } catch (error) {
    log("supa-gaps ERROR:", error instanceof Error ? error.message : error)
  }
  try {
    await runAccumulatedBacheIfDue(new Date())
  } catch (error) {
    log("bache-acc ERROR:", error instanceof Error ? error.message : error)
  }
  try {
    await runRolloverIfDue(new Date())
  } catch (error) {
    // Sin marcar lastRolloverDay: reintenta en el próximo tick.
    log("rollover ERROR:", error instanceof Error ? error.message : error)
  }
  try {
    await runMeetingRefreshIfDue(new Date())
  } catch (error) {
    // Best-effort: sin marcar la hora, reintenta en el próximo tick.
    log("meetings ERROR:", error instanceof Error ? error.message : error)
  }
  try {
    await runCaptchaSyncIfDue(new Date())
  } catch (error) {
    log("captcha ERROR:", error instanceof Error ? error.message : error)
  }
  try {
    // "En reunión ahora": consulta SOLO la BD local (sin tocar Google), cada
    // tick. Dedupe por uniqueKey (meeting:now) — un evento notifica una vez.
    // Fuera de ventana o con el kill-switch apagado: cero detección y cero
    // escrituras (early-return antes de notificar).
    const now = new Date()
    if (isWorkTime(now) && notificationsEnabled()) {
      const notified = await detectMeetingsNow(now)
      if (notified > 0) log(`meetings: ${notified} "en reunión" notificadas`)
    }
  } catch (error) {
    log("meetings-now ERROR:", error instanceof Error ? error.message : error)
  }
  try {
    await runHolidayRefreshIfDue(new Date())
  } catch (error) {
    log("holidays ERROR:", error instanceof Error ? error.message : error)
  }
  try {
    await runPeopleForceRefreshIfDue(new Date())
  } catch (error) {
    log("peopleforce ERROR:", error instanceof Error ? error.message : error)
  }
  try {
    await runWeekendPollSyncIfDue(new Date())
  } catch (error) {
    log("weekend-poll ERROR:", error instanceof Error ? error.message : error)
  }
  try {
    await runWeekendSyncQueueIfDue(new Date())
  } catch (error) {
    log("weekend-queue ERROR:", error instanceof Error ? error.message : error)
  }
}

async function main(): Promise<void> {
  if (!process.env.TURSO_DATABASE_URL || !process.env.TURSO_AUTH_TOKEN) {
    console.error("[sync-worker] Faltan TURSO_DATABASE_URL y/o TURSO_AUTH_TOKEN en el entorno.")
    process.exit(1)
  }
  if (!Number.isFinite(SYNC_INTERVAL_MS) || SYNC_INTERVAL_MS <= 0) {
    console.error(`[sync-worker] SYNC_INTERVAL_MS inválido: "${process.env.SYNC_INTERVAL_MS}"`)
    process.exit(1)
  }
  if (!Number.isFinite(INGEST_POLL_MS) || INGEST_POLL_MS <= 0) {
    console.error(`[sync-worker] INGEST_POLL_MS inválido: "${process.env.INGEST_POLL_MS}"`)
    process.exit(1)
  }

  log(`arrancando (intervalo ${SYNC_INTERVAL_MS}ms, ingest ${INGEST_POLL_MS}ms, once=${ONCE})`)
  // Intake lateral de ingesta: si no levanta (puerto ocupado, etc.), el sync
  // programado SIGUE — el fallo se loguea fuerte para que Dokploy lo muestre.
  try {
    await startIngestServer(resolveIngestPort())
  } catch (error) {
    console.error(
      "[sync-worker] intake lateral NO disponible (la cola no recibe pushes):",
      error instanceof Error ? error.message : error,
    )
  }
  await tick()
  await runIngestDrainIfDue()
  await runManualLoadsDrainIfDue()
  if (ONCE) {
    await runDailyGuardiaIfDue(new Date())
    await runCaptchaBotIfDue(new Date())
    log("--once: terminado")
    process.exit(0)
  }
  setInterval(() => void tick(), SYNC_INTERVAL_MS)
  setInterval(() => void runIngestDrainIfDue(), INGEST_POLL_MS)
  // Cargas manuales: timer propio y SIN ventana laboral (ver el comentario de
  // runManualLoadsDrainIfDue: la carga entra justo cuando la ventana cierra).
  setInterval(() => void runManualLoadsDrainIfDue(), MANUAL_LOADS_POLL_MS)
  // Parte diario: timer propio de 60s (no el tick de 5 min) para que algún
  // tick caiga sí o sí dentro del minuto 08:59 ART. El chequeo es puro
  // (fecha/hora + marcador) y no toca red ni BD salvo el día que corresponde.
  setInterval(() => void runDailyGuardiaIfDue(new Date()), 60_000)
  // Bot de captchas: timer de 60s para caer dentro del minuto exacto de cada
  // corte de ranking y para la cadencia de 2 min del aviso de pendientes.
  setInterval(() => void runCaptchaBotIfDue(new Date()), 60_000)
  // Tick de captcha con timer propio de 60s: el loop general corre cada
  // SYNC_INTERVAL_MS (5 min), así que un tick de 2 min necesita su propio
  // timer. `runCaptchaSyncIfDue` aplica el guard de cadencia y de horario.
  setInterval(() => void runCaptchaSyncIfDue(new Date()), 60_000)
}

main().catch((error) => {
  console.error("[sync-worker] fatal:", error)
  process.exit(1)
})
