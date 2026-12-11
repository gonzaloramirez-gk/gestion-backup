import { sql } from "drizzle-orm"

import { isWorkTime, toArgDate, toArgWeekday } from "@/lib/domain/date"
import { getDrizzleDb } from "@/lib/db/drizzle"
import { TRACKER_SCHEMA_SQL } from "@/lib/db/env"
import { listSyncJobNames, runSyncJobByName } from "@/lib/services/sync-jobs"
import {
  HANDLED_ELSEWHERE_JOBS,
  TICK_EXCLUDED_JOBS,
  VPS_ONLY_JOBS,
} from "@/lib/domain/cron-jobs"
import { acquireJobLease, releaseJobLease } from "@/lib/services/job-lease"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"
export const maxDuration = 300

/**
 * Dos modos:
 *
 * - `{"job":"<name>"}`: ejecuta ese job puntual (manual/debug).
 * - `{"mode":"tick"}` o sin job: ejecuta SOLO los jobs cuya cadencia venció.
 *   Es el modo del cron único `tracker-jobs-tick` (cada minuto). La cadencia
 *   real vive en `sync_state` (`last_run:<job>` / `last_day:<job>`), porque en
 *   Vercel el estado en memoria se pierde en cada cold start.
 *
 * Excluidos del tick:
 * - `manual-loads`: vive en el VPS junto a Soketi (drain a Google Sheets).
 * - `supabase`: tiene su propio endpoint (`/api/sync/platform`).
 * - `sync`: las planillas entran por el push de Apps Script a Vercel; el
 *   pull por cron no se usa. El job queda solo para un backfill manual.
 *
 * `ingest` NO se excluye aunque su intake sea innecesario (el push de Apps
 * Script va directo a `/api/ingest/sheets`): el **drenaje de la cola de
 * recompute** vive en ese mismo job (`drainRecomputeQueue`). Excluirlo dejaba
 * `task_recompute_queue` creciendo para siempre y `task_daily_stats` vacía —
 * el push inserta y ENCOLA, no recalcula, así que /seguimiento no mostraba
 * ningún día. Sus carriles de intake son no-ops sin jobs pendientes.
 */
const MAX_JOBS_PER_CALL = 5
const VPS_ONLY = VPS_ONLY_JOBS
const HANDLED_ELSEWHERE = HANDLED_ELSEWHERE_JOBS
const TICK_EXCLUDED = TICK_EXCLUDED_JOBS

const MIN_INTERVAL_MS: Record<string, number> = {
  ingest: 60_000,
  meetings: 20 * 60_000,
  "supa-gaps": 30 * 60_000,
  "bache-acc": 15 * 60_000,
  "meetings-now": 5 * 60_000,
  captcha: 10 * 60_000,
  "captcha-pending": 5 * 60_000,
  "captcha-ranking": 60_000,
  "daily-guardia": 60_000,
  "weekend-queue": 5 * 60_000,
  "weekend-poll": 5 * 60_000,
}
const DAILY_JOBS = new Set(["rollover", "holidays", "peopleforce", "ausencias", "captcha-rollup", "productivity-stale"])
const DEFAULT_INTERVAL_MS = 5 * 60_000

type Marker = Record<string, unknown>

function authorized(request: Request): boolean {
  const expected = process.env.CRON_SECRET
  const provided =
    request.headers.get("x-cron-secret") ??
    request.headers.get("authorization")?.replace(/^Bearer\s+/i, "")
  return expected ? provided === expected : process.env.NODE_ENV !== "production"
}

function validJobNames(): string[] {
  return listSyncJobNames().filter((name) => !VPS_ONLY.has(name) && !HANDLED_ELSEWHERE.has(name))
}

async function readMarkers(): Promise<Map<string, Marker>> {
  const db = getDrizzleDb()
  const rows = (await db.execute(sql`
    select key, value from ${sql.raw(`${TRACKER_SCHEMA_SQL}.sync_state`)}
     where key like 'last:%'
  `)) as unknown as Array<{ key: string; value: Marker | string | null }>
  const markers = new Map<string, Marker>()
  for (const row of rows) {
    if (row.value === null) continue
    markers.set(
      row.key,
      typeof row.value === "string" ? (JSON.parse(row.value) as Marker) : row.value,
    )
  }
  return markers
}

async function setMarker(key: string, value: Marker): Promise<void> {
  const db = getDrizzleDb()
  await db.execute(sql`
    insert into ${sql.raw(`${TRACKER_SCHEMA_SQL}.sync_state`)} (key, value, expires_at, updated_at)
    values (${key}, ${JSON.stringify(value)}::jsonb, null, now())
    on conflict (key) do update
      set value = excluded.value, updated_at = now()
  `)
}

async function runOne(name: string, now: Date): Promise<Record<string, unknown>> {
  const started = Date.now()
  const lease = await acquireJobLease(name)
  if (!lease) return { name, ok: true, skipped: "locked", ms: Date.now() - started }
  try {
    const result = await runSyncJobByName(name, now)
    return {
      ...result,
      skipped: result.due ? undefined : "not-due",
      ms: Date.now() - started,
    }
  } finally {
    await releaseJobLease(lease).catch(() => undefined)
  }
}

/** Tick del scheduler: corre solo los jobs cuya cadencia venció. */
async function runTick(): Promise<Record<string, unknown>> {
  const now = new Date()
  const today = toArgDate(now.toISOString())
  // Fuera de horario laboral, casi todos los jobs ya devuelven false en su
  // `isDue` (chequean `isWorkTime` adentro). Leer markers y recorrer el loop
  // completo solo quema Active CPU: el cron se invoca igual, pero acá se corta.
  //
  // Excepciones que SÍ corren de noche porque no tienen ventana:
  // - `weekend-queue`: pedidos manuales de guardias (24/7).
  // - `ingest`: drena la cola de recompute. Ojo: `ingest` no siempre estuvo en
  //   el tick (estuvo excluido hasta el fix del 2026-11-16); si se lo saltea
  //   acá, una carga fuera de horario no se refleja en /seguimiento hasta las
  //   09:00 del día siguiente.
  if (!isWorkTime(now)) {
    const results: Array<Record<string, unknown>> = []
    for (const name of ["weekend-queue", "ingest"]) {
      if (validJobNames().includes(name)) results.push(await runOne(name, now))
    }
    // `captcha-rollup` corre FUERA de horario por diseño (viernes >= 19:00,
    // después de la jornada). Sin este bloque el corte de arriba lo hacía
    // inalcanzable: el job existía pero nunca corría (detectado 2026-11-23).
    // El marker diario evita repetirlo en cada tick de la noche (el `isDue`
    // da true todo el viernes después de las 19).
    if (toArgWeekday(now) === 4 && validJobNames().includes("captcha-rollup")) {
      const markers = await readMarkers()
      if (markers.get("last_day:captcha-rollup")?.day !== today) {
        const result = await runOne("captcha-rollup", now)
        if (result.due === true) await setMarker("last_day:captcha-rollup", { day: today })
        results.push(result)
      }
    }
    return {
      ok: results.every((item) => item.ok !== false),
      mode: "tick",
      offHours: true,
      skippedCadence: 0,
      results,
    }
  }
  const markers = await readMarkers()
  const allowed = new Set(validJobNames().filter((name) => !TICK_EXCLUDED.has(name)))

  const ran: Array<Record<string, unknown>> = []
  let skippedCadence = 0

  for (const name of allowed) {
    if (DAILY_JOBS.has(name)) {
      if (markers.get(`last_day:${name}`)?.day === today) {
        skippedCadence += 1
        continue
      }
      const result = await runOne(name, now)
      if (result.due === true) await setMarker(`last_day:${name}`, { day: today })
      ran.push(result)
      continue
    }

    const min = MIN_INTERVAL_MS[name] ?? DEFAULT_INTERVAL_MS
    const lastAt = markers.get(`last_run:${name}`)?.at
    const lastMs = typeof lastAt === "string" ? Date.parse(lastAt) : Number.NaN
    if (Number.isFinite(lastMs) && now.getTime() - lastMs < min) {
      skippedCadence += 1
      continue
    }
    const result = await runOne(name, now)
    if (result.due === true) await setMarker(`last_run:${name}`, { at: now.toISOString() })
    ran.push(result)
  }

  return { ok: ran.every((item) => item.ok !== false), mode: "tick", skippedCadence, results: ran }
}

async function handle(request: Request): Promise<Response> {
  if (!authorized(request)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 })
  }

  const url = new URL(request.url)
  const body = (await request.json().catch(() => ({}))) as {
    job?: unknown
    jobs?: unknown
    mode?: unknown
  }

  const requested: string[] = []
  const push = (value: unknown) => {
    if (typeof value === "string" && value.trim() !== "") requested.push(value.trim())
  }
  push(url.searchParams.get("job"))
  if (Array.isArray(body.jobs)) body.jobs.forEach(push)
  push(body.job)

  const allowed = new Set(validJobNames())
  const names = [...new Set(requested)].filter((name) => allowed.has(name)).slice(0, MAX_JOBS_PER_CALL)

  if (names.length > 0) {
    const started = Date.now()
    const results: Array<Record<string, unknown>> = []
    for (const name of names) results.push(await runOne(name, new Date()))
    return Response.json({ ok: results.every((item) => item.ok !== false), ms: Date.now() - started, results })
  }

  if (body.mode === "tick" || requested.length === 0) {
    const started = Date.now()
    const result = await runTick()
    return Response.json({ ...result, ms: Date.now() - started })
  }

  return Response.json(
    {
      ok: false,
      error: "Sin jobs válidos. Usá {\"job\":\"...\"} o {\"mode\":\"tick\"}.",
      valid: validJobNames().sort(),
    },
    { status: 400 },
  )
}

export async function POST(request: Request): Promise<Response> {
  return handle(request)
}

export async function GET(request: Request): Promise<Response> {
  return handle(request)
}
