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
 * El tick del daemon es un loop sobre `SYNC_JOBS` (lib/services/sync-jobs.ts),
 * que conserva el orden y el try/catch por paso; mover un carril a ese registro
 * no cambia ventanas, cadencias ni defaults. El resto de los timers
 * independientes (ingesta, parte diario, bot de captcha) siguen viviendo acá.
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
import { isDailyGuardiaDue, runDailyGuardiaForDate } from "../lib/services/daily-guardia"
import { claimNextIngestJobExcluding, oldestPendingIngestAgeSeconds, reclaimStaleIngestJobs } from "../lib/db/repos/ingest-jobs-switch"
import { runCaptchaPendingCheck, runCaptchaRankingPostIfDue } from "../lib/services/captcha-slack-bot"
import { countRecomputeDates } from "../lib/db/repos/task-recompute-queue-switch"
import { drainIngestLaneFromJob, drainRecomputeQueue, resolveIngestPort, startIngestServer } from "../lib/services/ingest-intake"
import { SYNC_JOBS, log } from "../lib/services/sync-jobs"

const SYNC_INTERVAL_MS = Number(process.env.SYNC_INTERVAL_MS ?? 300_000)
const INGEST_POLL_MS = Number(process.env.INGEST_POLL_MS ?? 15_000)
const ONCE = process.argv.includes("--once")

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

let lastDailyGuardiaDate = ""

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

/**
 * Tick: loop sobre `SYNC_JOBS` en el orden histórico, con un try/catch por
 * paso (un paso que falla no aborta los siguientes). El log de error usa el
 * `name` del job, que es el mismo prefijo que tenía cada paso inline.
 */
async function runTick(): Promise<void> {
  for (const job of SYNC_JOBS) {
    try {
      const now = new Date()
      const ctx = { now }
      if (!job.isDue(ctx)) continue
      await job.run(ctx)
    } catch (error) {
      log(`${job.name} ERROR:`, error instanceof Error ? error.message : error)
    }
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
  if (ONCE) {
    await runDailyGuardiaIfDue(new Date())
    await runCaptchaBotIfDue(new Date())
    log("--once: terminado")
    process.exit(0)
  }
  setInterval(() => void tick(), SYNC_INTERVAL_MS)
  setInterval(() => void runIngestDrainIfDue(), INGEST_POLL_MS)
  // Parte diario: timer propio de 60s (no el tick de 5 min) para que algún
  // tick caiga sí o sí dentro del minuto 08:59 ART. El chequeo es puro
  // (fecha/hora + marcador) y no toca red ni BD salvo el día que corresponde.
  setInterval(() => void runDailyGuardiaIfDue(new Date()), 60_000)
  // Bot de captchas: timer de 60s para caer dentro del minuto exacto de cada
  // corte de ranking y para la cadencia de 2 min del aviso de pendientes.
  setInterval(() => void runCaptchaBotIfDue(new Date()), 60_000)
}

main().catch((error) => {
  console.error("[sync-worker] fatal:", error)
  process.exit(1)
})
