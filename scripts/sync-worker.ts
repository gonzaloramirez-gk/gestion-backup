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
 * las 11:00 UTC; con WORK_WEEKEND_DAYS = [sáb, dom] `isWorkDay` es true los 7
 * días, así que corre también sábado y domingo — no hay weekend skip), refresh
 * de meetings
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
 * no cambia ventanas, cadencias ni defaults. Los timers independientes
 * (ingesta, parte diario, bot de captcha) viven en `SYNC_TIMER_JOBS` del mismo
 * registro: cada `setInterval` propio sigue existiendo y los dispara por nombre
 * (`runSyncJobByName`), así que la concurrencia sigue siendo tick + timers en
 * paralelo, con las mismas cadencias.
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
import { resolveIngestPort, startIngestServer } from "../lib/services/ingest-intake"
import { SYNC_JOBS, log, runSyncJobByName } from "../lib/services/sync-jobs"
import { getDbDriver } from "../lib/db/driver"

const SYNC_INTERVAL_MS = Number(process.env.SYNC_INTERVAL_MS ?? 300_000)
const INGEST_POLL_MS = Number(process.env.INGEST_POLL_MS ?? 15_000)
/** Drain del outbox de cargas manuales (sin ventana laboral, ver el job). */
const MANUAL_LOADS_POLL_MS_RAW = Number(process.env.MANUAL_LOADS_POLL_MS ?? 30_000)
const MANUAL_LOADS_POLL_MS =
  Number.isFinite(MANUAL_LOADS_POLL_MS_RAW) && MANUAL_LOADS_POLL_MS_RAW > 0 ? MANUAL_LOADS_POLL_MS_RAW : 30_000
/** Tick de captcha: timer de 60s + la guarda de cadencia del job. */
const CAPTCHA_SYNC_TICK_MS = 60_000
const ONCE = process.argv.includes("--once")

/**
 * Recorte del worker por env: `WORKER_JOBS=manual-loads` deja SOLO ese job
 * (más los timers que correspondan). Sin la variable corre todo, como antes.
 * Se usa cuando el resto de los jobs ya vive en Vercel + Supabase Cron y el VPS
 * queda únicamente con Soketi y la carga manual.
 */
const WORKER_JOBS = new Set(
  (process.env.WORKER_JOBS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean),
)

function jobEnabled(name: string): boolean {
  return WORKER_JOBS.size === 0 || WORKER_JOBS.has(name)
}

/**
 * Dos fases del bot de captcha en el MISMO timer de 60 s, en el mismo orden y
 * con el MISMO instante que antes (primero pendientes, después ranking). Cada
 * fase se resuelve por nombre en el registro de jobs: el ranking mantiene su
 * cadencia de 60 s; el aviso de pendientes tiene guarda propia de 5 min y
 * además corre en el tick.
 */
async function runCaptchaBotTick(now: Date = new Date()): Promise<void> {
  if (jobEnabled("captcha-pending")) await runSyncJobByName("captcha-pending", now)
  if (jobEnabled("captcha-ranking")) await runSyncJobByName("captcha-ranking", now)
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
    if (!jobEnabled(job.name)) continue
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
  // Credentials are validated for the driver THIS process actually uses. The
  // worker used to demand Turso credentials unconditionally, so a Supabase
  // deploy could not even start it - and the opposite mistake (Turso creds with
  // DB_DRIVER=supabase) is the split-brain the whole switch exists to prevent.
  const driver = getDbDriver()
  if (driver === "libsql") {
    if (!process.env.TURSO_DATABASE_URL || !process.env.TURSO_AUTH_TOKEN) {
      console.error("[sync-worker] driver libsql: faltan TURSO_DATABASE_URL y/o TURSO_AUTH_TOKEN.")
      process.exit(1)
    }
  } else if (!process.env.SUPABASE_DB_URL && !process.env.DATABASE_URL) {
    console.error("[sync-worker] driver supabase: falta SUPABASE_DB_URL (o DATABASE_URL).")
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

  log(
    `arrancando (driver ${driver}, intervalo ${SYNC_INTERVAL_MS}ms, ingest ${INGEST_POLL_MS}ms, once=${ONCE}, jobs=${WORKER_JOBS.size === 0 ? "todos" : [...WORKER_JOBS].join(",")})`,
  )
  // Intake lateral de ingesta: solo si el job `ingest` está habilitado. Con el
  // push directo de Apps Script a Vercel, el intake del worker ya no se usa.
  if (jobEnabled("ingest")) {
    try {
      await startIngestServer(resolveIngestPort())
    } catch (error) {
      console.error(
        "[sync-worker] intake lateral NO disponible (la cola no recibe pushes):",
        error instanceof Error ? error.message : error,
      )
    }
  }
  await tick()
  if (jobEnabled("ingest")) await runSyncJobByName("ingest")
  if (jobEnabled("manual-loads")) await runSyncJobByName("manual-loads")
  if (ONCE) {
    if (jobEnabled("daily-guardia")) await runSyncJobByName("daily-guardia")
    if (jobEnabled("captcha-pending") || jobEnabled("captcha-ranking")) await runCaptchaBotTick()
    log("--once: terminado")
    process.exit(0)
  }
  setInterval(() => void tick(), SYNC_INTERVAL_MS)
  // Mismos timers y mismas cadencias: el disparo ahora se resuelve por nombre
  // en el registro (`SYNC_TIMER_JOBS`). Cada timer se activa solo si su job
  // quedó habilitado por `WORKER_JOBS`.
  if (jobEnabled("ingest")) setInterval(() => void runSyncJobByName("ingest"), INGEST_POLL_MS)
  // Cargas manuales: timer propio y SIN ventana laboral (ver el comentario del
  // job `manual-loads`: la carga entra justo cuando la ventana cierra).
  if (jobEnabled("manual-loads")) {
    setInterval(() => void runSyncJobByName("manual-loads"), MANUAL_LOADS_POLL_MS)
  }
  // Parte diario: timer propio de 60s (no el tick de 5 min) para que algún
  // tick caiga sí o sí dentro del minuto 08:59 ART. El chequeo es puro
  // (fecha/hora + marcador) y no toca red ni BD salvo el día que corresponde.
  if (jobEnabled("daily-guardia")) {
    setInterval(() => void runSyncJobByName("daily-guardia"), 60_000)
  }
  // Bot de captchas: timer de 60s para caer dentro del minuto exacto de cada
  // corte de ranking. El aviso de pendientes comparte timer pero su guarda es
  // de 5 min (y además corre en el tick del cron).
  if (jobEnabled("captcha-pending") || jobEnabled("captcha-ranking")) {
    setInterval(() => void runCaptchaBotTick(), 60_000)
  }
  // Tick de captcha con timer propio de 60s: la guarda de cadencia (default
  // 2 min) y el backoff por 429 viven en el job `captcha`.
  if (jobEnabled("captcha")) {
    setInterval(() => void runSyncJobByName("captcha"), CAPTCHA_SYNC_TICK_MS)
  }
}

main().catch((error) => {
  console.error("[sync-worker] fatal:", error)
  process.exit(1)
})
