/**
 * Registro de jobs del tick de sync (U2a).
 *
 * Extrae los 11 pasos que hoy viven dentro del loop de `scripts/sync-worker.ts`
 * a un registro nombrado e invocable de a uno. Es una MUDANZA, no un rediseño:
 * cada job conserva EXACTAMENTE la guarda (`isDue`) y el cuerpo (`run`) que
 * tenía dentro del worker, con las mismas variables de entorno, defaults,
 * ventanas, cadencias, orden y estado de módulo. El daemon pasa a ser un loop
 * sobre este registro con el mismo `try/catch` por paso.
 *
 * Cada job expone:
 *   - `name`: etiqueta estable; también es el prefijo del log de error del tick.
 *   - `isDue(ctx)`: guarda de ventana/cadencia. Puede tener efecto de marcado
 *     (fijar el slot/día/intervalo) porque así estaba en el worker: la guarda y
 *     el marcado eran la misma sentencia.
 *   - `run(ctx)`: el trabajo del paso. NO reimplementa lógica de negocio, solo
 *     la orquestación que vivía en el worker.
 *
 * Los timers independientes (ingesta, parte diario, bot de captcha) viven en
 * `SYNC_TIMER_JOBS` (U2b): mismo contrato `isDue`/`run`, invocables por nombre
 * con `runSyncJobByName`. El daemon conserva sus `setInterval` propios y los
 * dispara por nombre, así que la concurrencia (tick + timers en paralelo) y
 * las cadencias quedan EXACTAMENTE iguales.
 */
import { recomputeForMeetingChanges, rolloverDailyGoals, syncAllTaskSheets } from "./task-sheets"
import { syncAllInitiatives, resolvePlatformTransport } from "./supabase-sync"
import { detectAccumulatedBache } from "./bache-accumulated"
import { detectSupabaseLongGaps } from "./seguimiento"
import { notificationsEnabled } from "./notifications"
import {
  detectMeetingsNow,
  isMeetingRefreshDue,
  meetingRefreshIntervalMs,
  meetingRefreshMinutes,
  refreshAllMeetings,
} from "./google-meetings"
import { listMembersGlobalWithPerson } from "../db/repos/members-switch"
import { refreshHolidaysIfStale } from "./holidays"
import { refreshPeopleForceIfStale } from "./peopleforce"
import { projectWindow } from "./ausencias"
import { isWeekendScanWindow, postWeekendPollToSlack, scanWeekendPolls } from "./slack-weekend-poll"
import {
  claimNextWeekendSyncRequest,
  completeWeekendSyncRequest,
} from "../db/repos/weekend-switch"
import { runCaptchaTick } from "./captcha-sync"
import { drainManualLoadsSync } from "./manual-loads-sync"
import { captchaBackoffMaxMs, captchaBackoffMs, captchaSyncIntervalMs } from "../domain/captcha"
import { isDailyGuardiaDue, runDailyGuardiaForDate } from "./daily-guardia"
import {
  claimNextIngestJobExcluding,
  oldestPendingIngestAgeSeconds,
  reclaimStaleIngestJobs,
} from "../db/repos/ingest-jobs-switch"
import { runCaptchaPendingCheck, runCaptchaRankingPostIfDue } from "./captcha-slack-bot"
import { pruneCaptchaRaw, rollupCaptchaDays } from "./captcha-rollup"
import { countRecomputeDates } from "../db/repos/task-recompute-queue-switch"
import { drainIngestLaneFromJob, drainRecomputeQueue } from "./ingest-intake"
import { isWorkDay, isWorkTime, toArgDate, toArgHour, toArgWeekday, todayISO } from "../domain/date"
import { closeStaleProductivityIntervals } from "../db/repos/productivity-hours-switch"
import { notifyProductivityToggle } from "./productivity-hours-notify"

/** Tick de captcha (default 2 min): solo corre si hay token del día cargado. */
const CAPTCHA_SYNC_INTERVAL_MS = captchaSyncIntervalMs(process.env.CAPTCHA_SYNC_MINUTES)
/** Tope del backoff exponencial ante 429 (default 10 min). */
const CAPTCHA_BACKOFF_MAX_MS = captchaBackoffMaxMs(process.env.CAPTCHA_BACKOFF_MAX_MINUTES)

/** El rollover corría a las 11:00 UTC en Vercel (08:00 ART). */
const ROLLOVER_UTC_HOUR = 11

/** Roll-up de captcha: viernes a partir de esta hora ART (jornada cerrada). */
const CAPTCHA_ROLLUP_HOUR_ART = 19

/** Mismo formato que el daemon: `[sync-worker <iso>] ...`. */
export function log(...args: unknown[]): void {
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

let lastRolloverDay = ""
/** Warn de env Supabase faltante: una sola vez (sin spam cada tick). */
let warnedSupabaseEnv = false

/**
 * IDs vistos por iniciativa, VIVOS entre ticks. El set se llena con IDs del
 * payload Supabase (y checks por PK); no descarga todo el histórico al iniciar
 * el proceso. El sync conserva la BD como fuente de verdad ante reinicios.
 */
const supabaseKnownEvents = new Map<string, Set<number>>()

/** Throttle del chequeo de baches Supabase: 1x cada 15 min (las keys
 * idempotentes ya dedupean; no hace falta correrlo en cada tick de 5 min). */
let lastSupaGapCheckMs = 0
const SUPA_GAP_CHECK_INTERVAL_MS = 15 * 60 * 1000

/** Throttle de la alerta de acumulado diario de baches: 1x cada 15 min. */
let lastAccumulatedCheckMs = 0
const ACCUMULATED_CHECK_INTERVAL_MS = 15 * 60 * 1000

let lastMeetingRefreshMs = 0
let lastCaptchaSyncMs = 0
/** Racha de 429 y hasta cuándo no se reintenta: backoff exponencial del tick. */
let captchaRateLimitStreak = 0
let captchaBackoffUntilMs = 0
let lastHolidayRefreshDay = ""
let lastPeopleForceRefreshDay = ""
let lastAusenciasDay = ""
/** Cadencia del aviso de acumulados: vive en el tick, cada 5 minutos. */
const CAPTCHA_PENDING_INTERVAL_MS = 5 * 60_000
let lastCaptchaBotPendingMs = 0
let lastWeekendSyncSlot = ""

/** Single-flight del drain de cargas manuales (el timer corre cada 30 s). */
let manualLoadsInFlight = false

function weekendSyncSlot(now: Date): string | null {
  if (!isWeekendScanWindow(now)) return null
  const day = toArgDate(now.toISOString())
  return `${day}|${toArgHour(now)}`
}

/**
 * Presupuesto de una invocación acotada (U3b). Es OPCIONAL a propósito: el
 * daemon y el camino libsql NO lo pasan, así que sin presupuesto cada job
 * conserva el comportamiento de siempre ("hasta vaciar", sin techo). Solo el
 * cron acotado (U5) lo va a pasar.
 *
 * Contrato de las unidades que lo respetan:
 *   - `deadlineAt`: epoch ms. Se chequea ANTES de empezar cada unidad; una vez
 *     alcanzado, el bucle corta sin arrancar trabajo nuevo.
 *   - `maxItems`: techo de unidades de esta invocación (jobs de ingesta /
 *     tarea-fechas de recompute / tareas del pull). Al alcanzarlo, el resto
 *     queda reclamable por la próxima invocación.
 *   - Lo NO procesado nunca se consume ni se limpia: para los drenadores es
 *     dejar la fila en su cola; para el pull es no tocar la tarea.
 */
export interface SyncJobBudget {
  /** Epoch ms (`Date.now()`) a partir del cual NO se inicia una unidad nueva. */
  deadlineAt: number
  /** Máximo de unidades a procesar en esta invocación (>= 1). */
  maxItems: number
}

/**
 * Contexto del job. Lleva el instante del paso; el daemon crea un `Date` nuevo
 * por job (igual que antes cada paso llamaba a `new Date()`).
 *
 * `budget` (U3b) es opcional: ausente = sin techo, exactamente como hoy. Solo
 * lo pasa la invocación acotada del cron.
 */
export interface SyncJobContext {
  now: Date
  budget?: SyncJobBudget
}

/** Job del tick: guarda (`isDue`) + trabajo (`run`), invocable por nombre. */
export interface SyncJob {
  name: string
  isDue(ctx: SyncJobContext): boolean
  run(ctx: SyncJobContext): Promise<void>
}

export const SYNC_JOBS: readonly SyncJob[] = [
  {
    name: "sync",
    isDue(ctx) {
      noteWorkState(ctx.now)
      return isWorkTime(ctx.now)
    },
    async run(ctx) {
      const started = Date.now()
      log("sync: arrancando")
      // Con presupuesto, el pull recorre las más viejas primero y corta por
      // deadline/cantidad; sin él, `syncAllTaskSheets` no cambia ni el orden
      // ni el alcance.
      const results = await syncAllTaskSheets(ctx.budget)
      const failed = results.filter((r) => !r.ok)
      const skipped = results.filter((r) => r.skipped)
      log(
        `sync: ${results.length} tareas, ${failed.length} fallaron, ${skipped.length} con pull deshabilitado (${Date.now() - started}ms)`,
        failed.length > 0 ? failed.map((r) => `${r.taskId}: ${r.error}`) : "",
      )
    },
  },
  {
    name: "supabase",
    isDue(ctx) {
      if (!isWorkTime(ctx.now)) return false
      // SQL no usa la key REST: con DB_DRIVER=supabase + SUPABASE_DB_URL la RPC
      // se lee por la conexión que el worker ya tiene. Solo el camino HTTP
      // exige las credenciales de PostgREST.
      const configured =
        resolvePlatformTransport() === "sql" ||
        Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY)
      if (!configured) {
        if (!warnedSupabaseEnv) {
          warnedSupabaseEnv = true
          console.warn(
            "[sync-worker] supabase: skip (sin SUPABASE_DB_URL en modo SQL ni SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY en modo HTTP)",
          )
        }
        return false
      }
      return true
    },
    async run() {
      // Best-effort: NUNCA lanza (un fallo no rompe el sync de planillas).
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
        console.warn("[sync-worker] supabase ERROR:", error instanceof Error ? error.message : error)
      }
    },
  },
  {
    name: "supa-gaps",
    isDue(ctx) {
      if (!isWorkTime(ctx.now) || !notificationsEnabled()) return false
      if (ctx.now.getTime() - lastSupaGapCheckMs < SUPA_GAP_CHECK_INTERVAL_MS) return false
      lastSupaGapCheckMs = ctx.now.getTime()
      return true
    },
    async run(ctx) {
      const started = Date.now()
      const notified = await detectSupabaseLongGaps(todayISO(), ctx.budget)
      if (notified > 0) log(`supa-gaps: ${notified} baches largos notificados (${Date.now() - started}ms)`)
    },
  },
  {
    name: "bache-acc",
    // Alerta de acumulado diario: 1x cada 15 min y solo dentro de la ventana
    // laboral con el kill-switch de notificaciones encendido (misma regla que
    // supa-gaps).
    isDue(ctx) {
      if (!isWorkTime(ctx.now) || !notificationsEnabled()) return false
      if (ctx.now.getTime() - lastAccumulatedCheckMs < ACCUMULATED_CHECK_INTERVAL_MS) return false
      lastAccumulatedCheckMs = ctx.now.getTime()
      return true
    },
    async run() {
      const started = Date.now()
      const notified = await detectAccumulatedBache()
      if (notified > 0) log(`bache-acc: ${notified} acumulados notificados (${Date.now() - started}ms)`)
    },
  },
  {
    name: "rollover",
    isDue(ctx) {
      const todayUtc = ctx.now.toISOString().slice(0, 10)
      if (lastRolloverDay === todayUtc) return false
      if (ctx.now.getUTCHours() < ROLLOVER_UTC_HOUR) return false
      if (!isWorkDay(ctx.now)) {
        // isWorkDay incluye sábado y domingo (WORK_WEEKEND_DAYS), así que el
        // rollover también corre el fin de semana: con la config confirmada
        // esta rama no se alcanza y queda como red de seguridad. (El comentario
        // viejo decía "fin de semana no se toca la hoja" — era falso.)
        lastRolloverDay = todayUtc
        log("rollover: skip (fin de semana)")
        return false
      }
      if (!isWorkTime(ctx.now)) {
        // Fuera de ventana: NO se marca el día — corre cuando abre la ventana.
        return false
      }
      return true
    },
    async run(ctx) {
      const started = Date.now()
      log("rollover: arrancando")
      const { archived, created } = await rolloverDailyGoals()
      lastRolloverDay = ctx.now.toISOString().slice(0, 10)
      log(`rollover: ${archived} archivados, ${created} creados (${Date.now() - started}ms)`)
    },
  },
  {
    name: "meetings",
    isDue(ctx) {
      if (!isWorkTime(ctx.now)) return false
      const intervalMs = meetingRefreshIntervalMs()
      if (!isMeetingRefreshDue(lastMeetingRefreshMs, ctx.now.getTime(), intervalMs)) return false
      lastMeetingRefreshMs = ctx.now.getTime()
      return true
    },
    async run(ctx) {
      const started = Date.now()
      log(`meetings: refresh cada ${meetingRefreshMinutes()}min`)
      const { refreshed, linked, changedPersonIds, newEvents } = await refreshAllMeetings(ctx.budget)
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
    },
  },
  {
    name: "captcha",
    isDue(ctx) {
      // Fuera del horario laboral (lun-vie 9-18, finde 9-13 ART): deshabilitado.
      if (!isWorkTime(ctx.now)) return false
      const nowMs = ctx.now.getTime()
      if (nowMs < captchaBackoffUntilMs) return false
      if (nowMs - lastCaptchaSyncMs < CAPTCHA_SYNC_INTERVAL_MS) return false
      lastCaptchaSyncMs = nowMs
      return true
    },
    async run(ctx) {
      const result = await runCaptchaTick(ctx.now)
      if (!result.ticked) {
        if (result.reason === "rate_limited") {
          const nowMs = ctx.now.getTime()
          captchaRateLimitStreak += 1
          const delayMs = captchaBackoffMs(captchaRateLimitStreak, CAPTCHA_SYNC_INTERVAL_MS, CAPTCHA_BACKOFF_MAX_MS)
          // Al llegar al tope la próxima racha arranca de nuevo en la base.
          if (delayMs >= CAPTCHA_BACKOFF_MAX_MS) captchaRateLimitStreak = 0
          captchaBackoffUntilMs = nowMs + delayMs
          log(`captcha: rate limited (HTTP 429) — reintento en ${Math.round(delayMs / 60_000)} min`)
          return
        }
        if (result.reason !== "no_token") log(`captcha: sin tick (${result.reason}${result.detail ? ` ${result.detail}` : ""})`)
        return
      }
      captchaRateLimitStreak = 0
      captchaBackoffUntilMs = 0
      log(`captcha: +${result.inserted}/${result.fetched} (${result.artDate})`)
    },
  },
  {
    name: "captcha-rollup",
    // Roll-up semanal: viernes después de la jornada. Rehace 21 días
    // (idempotente) para auto-reparar un viernes perdido y recién después
    // purga el crudo. El purge solo borra días que ya tienen roll-up.
    isDue(ctx) {
      if (process.env.CAPTCHA_ROLLUP_DISABLED === "1") return false
      if (toArgWeekday(ctx.now) !== 4) return false
      return toArgHour(ctx.now) >= CAPTCHA_ROLLUP_HOUR_ART
    },
    async run(ctx) {
      const started = Date.now()
      const hasta = toArgDate(ctx.now.toISOString())
      const rolled = await rollupCaptchaDays(hasta)
      log(
        `captcha-rollup: ${rolled.days} días, ${rolled.rows} filas (${rolled.from}..${rolled.to}) (${Date.now() - started}ms)`,
      )
      const pruned = await pruneCaptchaRaw(ctx.now)
      if (pruned.deleted > 0) {
        log(`captcha-rollup: purge < ${pruned.cutoff} → ${pruned.deleted} filas de crudo`)
      }
    },
  },
  {
    name: "meetings-now",
    // "En reunión ahora": consulta SOLO la BD local (sin tocar Google), cada
    // tick. Dedupe por uniqueKey (meeting:now) — un evento notifica una vez.
    // Fuera de ventana o con el kill-switch apagado: cero detección y cero
    // escrituras (early-return antes de notificar).
    isDue(ctx) {
      return isWorkTime(ctx.now) && notificationsEnabled()
    },
    async run(ctx) {
      const notified = await detectMeetingsNow(ctx.now)
      if (notified > 0) log(`meetings: ${notified} "en reunión" notificadas`)
    },
  },
  {
    name: "holidays",
    // Cache de feriados: 1x/día ART. Fuera de ventana: no se marca el día —
    // corre cuando abre la ventana. Best-effort: el service degrada (VR-6).
    isDue(ctx) {
      if (!isWorkTime(ctx.now)) return false
      const todayArt = toArgDate(ctx.now.toISOString())
      if (lastHolidayRefreshDay === todayArt) return false
      lastHolidayRefreshDay = todayArt
      return true
    },
    async run() {
      const started = Date.now()
      const { fetched, source } = await refreshHolidaysIfStale()
      if (fetched) log(`holidays: refresh desde ${source} (${Date.now() - started}ms)`)
    },
  },
  {
    name: "peopleforce",
    // Licencias de PeopleForce: 1x/día ART (el service tiene day-marker
    // propio; el guard de acá evita el chequeo repetido en cada tick).
    // Best-effort: sin API key o con fallo el service degrada (REQ-2/REQ-8).
    isDue(ctx) {
      if (!isWorkTime(ctx.now)) return false
      const todayArt = toArgDate(ctx.now.toISOString())
      if (lastPeopleForceRefreshDay === todayArt) return false
      lastPeopleForceRefreshDay = todayArt
      return true
    },
    async run() {
      const started = Date.now()
      const { fetched, matched, unmatched } = await refreshPeopleForceIfStale()
      if (fetched) {
        log(`peopleforce: ${matched} licencias matcheadas, ${unmatched} sin match (${Date.now() - started}ms)`)
      }
    },
  },
  {
    name: "ausencias",
    // Proyección a `auth_custom.ausencias`: 1x/día ART. El orden del array
    // importa — corre después de `peopleforce`, así proyecta el espejo fresco.
    // `AUSENCIAS_MODE=shadow` (default) solo reporta; `live` publica.
    isDue(ctx) {
      if (!isWorkTime(ctx.now)) return false
      const todayArt = toArgDate(ctx.now.toISOString())
      if (lastAusenciasDay === todayArt) return false
      lastAusenciasDay = todayArt
      return true
    },
    async run() {
      const started = Date.now()
      try {
        const report = await projectWindow()
        const { vacation, peopleforce, manual } = report
        log(
          `ausencias [${report.mode}] ${report.from}..${report.to} · ` +
            `vac ${vacation.published}pub/${vacation.failed}fail/${vacation.cancelled}canc · ` +
            `pf ${peopleforce.published}pub/${peopleforce.failed}fail/${peopleforce.cancelled}canc · ` +
            `man ${manual.published}pub/${manual.failed}fail/${manual.cancelled}canc ` +
            `(${Date.now() - started}ms)`,
        )
      } catch (error) {
        // Sin marcar el día: reintenta en el próximo tick. Un fallo de la
        // proyección no debe romper el resto del tick.
        lastAusenciasDay = ""
        log("ausencias ERROR:", error instanceof Error ? error.message : error)
      }
    },
  },
  {
    name: "weekend-poll",
    // El slot día|hora garantiza 1 scan por banda horaria exacta. Usa force:true
    // (replace total de reacciones, nunca append); fuera de ventana no hace nada.
    isDue(ctx) {
      const slot = weekendSyncSlot(ctx.now)
      if (!slot) return false
      if (slot === lastWeekendSyncSlot) return false
      lastWeekendSyncSlot = slot
      return true
    },
    async run(ctx) {
      const slot = weekendSyncSlot(ctx.now)
      try {
        const summary = await scanWeekendPolls({ force: true, now: ctx.now })
        log(`weekend-poll: slot ${slot} ${summary.ok}/${summary.channels} canal · ${summary.reactionsStored} reacciones`)
      } catch (error) {
        // Sin marcar el slot: reintenta en el próximo tick.
        lastWeekendSyncSlot = ""
        log("weekend-poll ERROR:", error instanceof Error ? error.message : error)
      }
    },
  },
  {
    name: "weekend-queue",
    // Cola manual de guardias: corre en CADA tick sin ventana (el pedido es
    // explícito del usuario). Best-effort por pedido: un fallo marca error y
    // sigue con el siguiente; nunca rompe el tick.
    isDue() {
      return true
    },
    async run(ctx) {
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
            const summary = await scanWeekendPolls({ force: true, now: ctx.now })
            await completeWeekendSyncRequest(
              request.id,
              true,
              `${summary.ok}/${summary.channels} canal · ${summary.reactionsStored} reacciones`,
            )
            log(
              `weekend-queue: scan ${request.id.slice(0, 8)} ${summary.ok}/${summary.channels} canal · ${summary.reactionsStored} reacciones`,
            )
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
    },
  },
  {
    name: "captcha-pending",
    // Aviso de acumulados: vive en el TICK (no en el timer del worker) con
    // cadencia de 5 minutos. Antes corría con el timer de 60 s del VPS y una
    // guarda de 2 min; al pasarlo al tick queda atado al scheduler del cron y
    // no depende de que el worker esté vivo.
    isDue(ctx) {
      if (ctx.now.getTime() - lastCaptchaBotPendingMs < CAPTCHA_PENDING_INTERVAL_MS) return false
      lastCaptchaBotPendingMs = ctx.now.getTime()
      return true
    },
    async run(ctx) {
      try {
        await runCaptchaPendingCheck(ctx.now)
      } catch (error) {
        log("captcha-bot pendientes ERROR:", error instanceof Error ? error.message : error)
      }
    },
  },
]

/**
 * Timers independientes (U2b).
 *
 * Estos carriles NO corren dentro del tick: cada uno tiene su `setInterval`
 * propio en el daemon (ingesta cada `INGEST_POLL_MS` = 15 s; parte diario y
 * ranking de captcha cada 60 s) y corre EN PARALELO al tick. El daemon los
 * dispara por nombre con `runSyncJobByName` y la concurrencia no cambia:
 * mismos timers, mismas cadencias, mismos cuerpos.
 *
 * El estado de módulo del marcado se mudó junto con los cuerpos (mismo
 * proceso). El orden "marcar ANTES de correr el trabajo" se conserva tal
 * cual: cambiarlo es U3/U4, no esta unidad.
 */
let lastDailyGuardiaDate = ""

/** Carriles de ingesta en vuelo en ESTE proceso (ver el job `ingest`). */
const INGEST_MAX_LANES = 3
const ingestInFlightByPlanilla = new Set<string>()

export const SYNC_TIMER_JOBS: readonly SyncJob[] = [
  {
    name: "ingest",
    // Sin ventana horaria: el push del intake ES el schedule y el timer de
    // 15 s el único disparador. No hay guarda de tiempo; el tope de carriles
    // es estado in-process y se chequea en `run`, igual que en el worker.
    isDue() {
      return true
    },
    /**
     * Drain de la cola async de ingesta (ver lib/services/ingest-intake.ts).
     * Best-effort: nunca rompe el tick.
     *
     * Paralelo por planilla (hasta INGEST_MAX_LANES carriles): la misma
     * planilla nunca corre en paralelo — el set in-flight la reserva en este
     * proceso y el claim atómico la bloquea a nivel BD (vale entre
     * procesos/reinicios) —, mientras planillas distintas drenan en paralelo
     * bajo Promise.all. Cada carril es ilimitado por tick (drena SU planilla
     * hasta vaciarla) SALVO que el `ctx.budget` de la invocación acotada esté
     * presente: ahí el cupo total se reparte entre los carriles sembrados, que
     * cortan por cantidad/deadline y dejan el resto reclamable. Los ticks
     * solapados solo suman carriles hasta el tope global; el resto de workers
     * (sync, supabase, meetings…) conservan su single-flight propio.
     */
    async run(ctx) {
      if (ingestInFlightByPlanilla.size >= INGEST_MAX_LANES) return
      try {
        await reclaimStaleIngestJobs()
      } catch (error) {
        log("ingest-reclaim ERROR:", error instanceof Error ? error.message : error)
      }
      // Presupuesto de la invocación (U3b). Sin él, los carriles quedan
      // ilimitados y el camino es idéntico al del daemon.
      const budget = ctx.budget
      const laneCount =
        budget === undefined
          ? INGEST_MAX_LANES
          : Math.max(1, Math.min(INGEST_MAX_LANES, Math.floor(budget.maxItems)))
      // Cupo por carril = techo global / carriles sembrados: así el total de
      // jobs de ingesta NO supera `maxItems` aunque los carriles corran en
      // paralelo (cada uno cuenta lo suyo y no comparten contador).
      const laneBudget =
        budget === undefined
          ? undefined
          : {
              deadlineAt: budget.deadlineAt,
              maxItems: Math.max(1, Math.floor(budget.maxItems / laneCount)),
            }
      // Seeds secuenciales (sin carrera entre sí): cada claim ya excluye las
      // planillas con carril abierto + las que tienen un job running en BD.
      const lanes: Array<Promise<void>> = []
      let processed = 0
      let done = 0
      for (let i = ingestInFlightByPlanilla.size; i < laneCount; i += 1) {
        // Deadline ANTES de reclamar: si ya venció, no se toma trabajo nuevo.
        if (budget && Date.now() >= budget.deadlineAt) break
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
          drainIngestLaneFromJob(claimed, laneBudget)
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
      // El drain de recompute corre DESPUÉS de los carriles, en el mismo tick:
      // los pushes de este tick ya encolaron sus fechas, así que agruparlas
      // ahora coalesce todo lo del tick en un recompute por tarea en vez de uno
      // por job.
      const recompute = await drainRecomputeQueue(budget).catch((error) => {
        log("ingest-recompute ERROR:", error instanceof Error ? error.message : error)
        return { tasks: 0, dates: 0, failed: 0 }
      })
      // Resumen por tick con la edad del pending más viejo: la latencia de la
      // ingesta se ve en el log sin tocar la UI (durante el incidente
      // 2026-10-01 sólo se veía `pending` — un número que no distingue
      // encolado de colgado).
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
    },
  },
  {
    /**
     * Drain del outbox de cargas manuales de tareas (ver
     * lib/services/manual-loads-sync.ts).
     *
     * Por qué timer propio y no un paso del tick:
     *  - La carga se hace en el horario en que la persona NO trackea tareas, y
     *    el envío a la hoja tiene que salir cerca del cierre de la ventana
     *    (~18:00 ART), justo cuando `isWorkTime` cierra la ventana: colgarla del
     *    tick la dejaría pendiente hasta las 09:00 del día siguiente.
     *  - SIN gate de ventana: si entra 18:05, tiene que salir ya.
     *  - Single-flight: Google puede tardar más que el intervalo; un drain
     *    solapado reclamaría otra fila. La reubicación por `client_event_id`
     *    evita el duplicado en la hoja, pero el solape se evita igual.
     * Best-effort: nunca rompe el proceso.
     */
    name: "manual-loads",
    isDue() {
      return true
    },
    async run() {
      if (manualLoadsInFlight) return
      manualLoadsInFlight = true
      try {
        const summary = await drainManualLoadsSync()
        // Config faltante (deploy sin env) no es un error de datos: no quemamos
        // reintentos, solo lo dejamos visible en el log.
        if (summary.error) log("manual-loads CONFIG:", summary.error)
      } finally {
        manualLoadsInFlight = false
      }
    },
  },
  {
    name: "daily-guardia",
    // Guarda pura: día hábil + a partir de 08:59 ART + no marcado hoy. El
    // marcado del día vive en `run` (igual que antes: se cierra el día al
    // terminar, excepto `retry`, para que ningún otro tick toque la feature).
    isDue(ctx) {
      return isDailyGuardiaDue(ctx.now, lastDailyGuardiaDate).due
    },
    /**
     * Parte diario de guardia: UN SOLO intento normal por día hábil, dentro del
     * minuto 08:59 ART (el timer dedicado de 60s garantiza que algún tick caiga
     * en ese minuto). Única excepción: si falla la API del dato, ese run no
     * postea y el próximo tick postea sin dato (máximo 2 runs y 1 solo mensaje
     * por día). El día se cierra SOLO cuando el parte quedó publicado (`posted`)
     * o ya lo estaba (`already-posted`): un salteo (`skipped` /
     * `claimed-elsewhere`) o un fallo (`error` / `retry`) NO cierra el día, así
     * que el próximo tick vuelve a reclamar y publica (una reserva con
     * `posting_at` NULL o una lease vencida es retomable). Si el proceso muere a
     * mitad de corrida, al reiniciar la fila `pending` permite retomar sin
     * duplicar un post enviado.
     */
    async run(ctx) {
      const artDate = toArgDate(ctx.now.toISOString())
      try {
        const result = await runDailyGuardiaForDate(artDate)
        // Solo cierra el día si efectivamente publicó o ya estaba publicado:
        // `skipped` / `claimed-elsewhere` / `error` / `retry` dejan el día
        // abierto para que el próximo tick reclame y publique.
        if (result.status === "posted" || result.status === "already-posted") {
          lastDailyGuardiaDate = artDate
        }
        log(
          `daily-guardia: ${artDate} ${result.status}${
            result.status === "posted" ? ` ts=${result.ts}` : ""
          }${result.status === "error" || result.status === "retry" ? ` (${result.reason})` : ""}`,
        )
      } catch (error) {
        lastDailyGuardiaDate = artDate
        log("daily-guardia ERROR:", error instanceof Error ? error.message : error)
      }
    },
  },
  {
    // Fase 2: el service matchea el minuto del corte, saltea feriados y
    // dedupea por slot en BD, así que llamarlo cada 60 s es seguro y es lo que
    // hacía el timer del worker: sin guarda de tiempo acá.
    name: "captcha-ranking",
    isDue() {
      return true
    },
    async run(ctx) {
      try {
        await runCaptchaRankingPostIfDue(ctx.now)
      } catch (error) {
        log("captcha-bot ranking ERROR:", error instanceof Error ? error.message : error)
      }
    },
  },
  {
    // Red de seguridad del switch de horas de productividad (migración 124):
    // cierra los intervalos que quedaron abiertos de un día anterior a las
    // 23:59:59 ART de SU día, con `auto_stale` (visible para el supervisor).
    // Sin esto una fila abierta bloquea la próxima activación por el índice
    // único; el repo además lo resuelve al abrir, esto deja el estado limpio.
    // Una vez por día: el primer tick hábil lo corre.
    name: "productivity-stale",
    isDue() {
      return true
    },
    async run(ctx) {
      try {
        const today = toArgDate(ctx.now.toISOString())
        const closed = await closeStaleProductivityIntervals(today)
        if (closed.length > 0) log(`productivity-stale: ${closed.length} intervalo(s) cerrados`)
        // In-app only: the supervisor sees that the mode was closed by the
        // safety net, with its real duration. No Slack at 09:00.
        for (const interval of closed) {
          try {
            await notifyProductivityToggle({
              personId: interval.personId,
              intervalId: interval.id,
              event: "ended",
              startedAt: interval.startedAt,
              at: interval.endedAt ?? ctx.now.toISOString(),
              reason: interval.closedReason ?? "auto_stale",
              slack: false,
            })
          } catch {
            // Best-effort: a notification failure never re-opens or breaks the close.
          }
        }
      } catch (error) {
        log("productivity-stale ERROR:", error instanceof Error ? error.message : error)
      }
    },
  },
]

/** Todos los jobs del registro (tick + timers) por nombre. */
const JOBS_BY_NAME = new Map<string, SyncJob>(
  [...SYNC_JOBS, ...SYNC_TIMER_JOBS].map((job) => [job.name, job]),
)

/** Nombres válidos del registro (para validar endpoints de cron). */
export function listSyncJobNames(): string[] {
  return [...JOBS_BY_NAME.keys()]
}

export type SyncJobRunResult = {
  name: string
  /** false = la guarda `isDue` lo salteó (fuera de ventana o cadencia). */
  due: boolean
  ok: boolean
  error?: string
}

/**
 * Disparo por nombre: resuelve el job en el registro y aplica la misma guarda
 * y el mismo try/catch por paso que el tick. Lo usa el daemon para los timers
 * independientes (nunca los mete dentro del loop del tick: la concurrencia no
 * cambia) y es el punto de entrada para los endpoints de cron de U5, que son
 * los que van a pasar el `budget` acotado.
 */
export async function runSyncJobByName(
  name: string,
  now: Date = new Date(),
  budget?: SyncJobBudget,
): Promise<SyncJobRunResult> {
  const job = JOBS_BY_NAME.get(name)
  if (!job) {
    log(`${name} ERROR: job desconocido en el registro`)
    return { name, due: false, ok: false, error: "unknown-job" }
  }
  const ctx: SyncJobContext = { now, budget }
  try {
    if (!job.isDue(ctx)) return { name, due: false, ok: true }
    await job.run(ctx)
    return { name, due: true, ok: true }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log(`${job.name} ERROR:`, message)
    return { name, due: true, ok: false, error: message }
  }
}
