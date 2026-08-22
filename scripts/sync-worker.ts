/**
 * Sync worker (VPS/Dokploy) — reemplaza el cron de sync de Vercel/GitHub Actions.
 *
 * Corre el pipeline de planillas (syncAllTaskSheets) cada SYNC_INTERVAL_MS
 * (default 5 min) SOLO dentro de la ventana laboral argentina (isWorkTime),
 * y el rollover diario de objetivos 1 vez por día a partir de las 11:00 UTC
 * (misma regla que el cron de Vercel: weekend skip incluido).
 *
 * Uso:
 *   npx tsx scripts/sync-worker.ts            # daemon (Docker/Dokploy)
 *   npx tsx scripts/sync-worker.ts --once     # una corrida y sale (test)
 *
 * Env requeridas:
 *   TURSO_DATABASE_URL
 *   TURSO_AUTH_TOKEN
 *
 * Env opcionales:
 *   SYNC_INTERVAL_MS      (default 300000)
 *   NOTIFICATIONS_ENABLED (default true — misma regla que la app)
 *
 * No expone HTTP: el VPS solo necesita salida a internet (Turso + Google
 * Sheets). No hace falta puerto, dominio ni Cloudflare Tunnel.
 */
import { rolloverDailyGoals, syncAllTaskSheets } from "../lib/services/task-sheets"
import { detectMeetingsNow, refreshAllMeetings } from "../lib/services/google-meetings"
import { refreshHolidaysIfStale } from "../lib/services/holidays"
import { isWorkDay, isWorkTime, toArgDate, toArgHour } from "../lib/domain/date"

const SYNC_INTERVAL_MS = Number(process.env.SYNC_INTERVAL_MS ?? 300_000)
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
  log(
    `sync: ${results.length} tareas, ${failed.length} fallaron (${Date.now() - started}ms)`,
    failed.length > 0 ? failed.map((r) => `${r.taskId}: ${r.error}`) : "",
  )
}

let lastRolloverDay = ""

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

  const started = Date.now()
  log("rollover: arrancando")
  const { archived, created } = await rolloverDailyGoals()
  lastRolloverDay = todayUtc
  log(`rollover: ${archived} archivados, ${created} creados (${Date.now() - started}ms)`)
}

let lastMeetingRefreshHour = -1

/**
 * Refresca las reuniones de Calendar de todas las personas vinculadas, UNA vez
 * por hora dentro del horario laboral (guard por hora ART). Los fetch a Google
 * quedan acotados (~10/día/persona). Best-effort: un fallo no rompe el tick.
 */
async function runMeetingRefreshIfDue(now: Date): Promise<void> {
  if (!isWorkTime(now)) return
  const hour = toArgHour(now)
  if (hour === lastMeetingRefreshHour) return
  lastMeetingRefreshHour = hour

  const started = Date.now()
  log("meetings: refresh horario")
  const { refreshed, linked } = await refreshAllMeetings()
  log(`meetings: ${refreshed} personas, ${linked} con datos (${Date.now() - started}ms)`)
}

let lastHolidayRefreshDay = ""

/**
 * Cache de feriados: 1x/día ART (el chequeo del meta es barato; el refresh
 * real descarga 2026/2027 + overrides). Best-effort: la API puede fallar y
 * el service degrada a fallback sin error (VR-6).
 */
async function runHolidayRefreshIfDue(now: Date): Promise<void> {
  const todayArt = toArgDate(now.toISOString())
  if (lastHolidayRefreshDay === todayArt) return
  lastHolidayRefreshDay = todayArt

  const started = Date.now()
  const { fetched, source } = await refreshHolidaysIfStale()
  if (fetched) log(`holidays: refresh desde ${source} (${Date.now() - started}ms)`)
}

async function tick(): Promise<void> {
  try {
    await runSync()
  } catch (error) {
    log("sync ERROR:", error instanceof Error ? error.message : error)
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
    // "En reunión ahora": consulta SOLO la BD local (sin tocar Google), cada
    // tick. Dedupe por uniqueKey (meeting:now) — un evento notifica una vez.
    const notified = await detectMeetingsNow()
    if (notified > 0) log(`meetings: ${notified} "en reunión" notificadas`)
  } catch (error) {
    log("meetings-now ERROR:", error instanceof Error ? error.message : error)
  }
  try {
    await runHolidayRefreshIfDue(new Date())
  } catch (error) {
    log("holidays ERROR:", error instanceof Error ? error.message : error)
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

  log(`arrancando (intervalo ${SYNC_INTERVAL_MS}ms, once=${ONCE})`)
  await tick()
  if (ONCE) {
    log("--once: terminado")
    process.exit(0)
  }
  setInterval(() => void tick(), SYNC_INTERVAL_MS)
}

main().catch((error) => {
  console.error("[sync-worker] fatal:", error)
  process.exit(1)
})