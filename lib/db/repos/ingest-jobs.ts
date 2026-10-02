/**
 * Async ingest job queue (migration 079) — mirror of the weekend_sync_requests
 * pattern (lib/db/repos/weekend.ts): the worker sidecar enqueues Sheets pushes
 * (fast 202) and the drain loop consumes them via ingestSheetPush.
 *
 * Conventions (same as the other repos): snake_case rows, camelCase domain,
 * randomUUID ids. Parallel per-planilla lanes: SELECT + conditional UPDATE is
 * the atomic claim primitive (the UPDATE's affected-row count decides
 * ownership), no transactions needed.
 */
import { randomUUID } from "node:crypto"

import type { SheetsIngestBody } from "../../services/sheets-ingest"
import { mutate, query, queryOne } from "../query"
import type { IngestJobRow } from "../schema"

export type IngestJobStatus = "pending" | "running" | "done" | "error"

export type IngestJob = {
  id: string
  planilla: string
  payload: string
  status: IngestJobStatus
  attempts: number
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  result: string | null
}

/** Retry budget for transient failures (terminal errors skip it, see intake). */
export const INGEST_JOB_MAX_ATTEMPTS = 5

/**
 * A running job older than this is presumed orphaned (worker crash) and reclaimed.
 *
 * Bajado de 10 min a 3 min el 2026-10-01: desde que el push sólo inserta y
 * encola (092), el trabajo dentro del lock por planilla es de milisegundos —
 * 3 min es holgado para cualquier insert sano y, sobre todo, acota a 3 min el
 * congelamiento de una planilla entera cuando un job se cuelga de verdad (el
 * incidente: 27 min de espera + job `6ff797f7` colgado, 80 jobs encolados y 0
 * procesados). Antes, un cuelgue de 10 min bloqueaba la flota por el doble de
 * tiempo del necesario.
 */
export const INGEST_JOB_STALE_RUNNING_MS = 3 * 60 * 1000

function toJob(row: IngestJobRow): IngestJob {
  return {
    id: row.id,
    planilla: row.planilla,
    payload: row.payload,
    status: row.status,
    attempts: Number(row.attempts ?? 0),
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    result: row.result,
  }
}

/**
 * Enqueues a validated ingest body for async processing. The body is already
 * validated by validateIngestBody at the HTTP edge; the payload is stored as
 * JSON for the drain loop to re-parse and run through ingestSheetPush.
 */
export async function enqueueIngestJob(planilla: string, body: SheetsIngestBody): Promise<IngestJob> {
  const now = new Date().toISOString()
  const id = randomUUID()
  await mutate(
    "INSERT INTO ingest_jobs (id, planilla, payload, status, attempts, created_at) VALUES (?, ?, ?, 'pending', 0, ?)",
    [id, planilla, JSON.stringify(body), now],
  )
  const row = await queryOne<IngestJobRow>("SELECT * FROM ingest_jobs WHERE id = ?", [id])
  if (!row) throw new Error("Could not read back the enqueued ingest job")
  return toJob(row)
}

export async function getIngestJob(id: string): Promise<IngestJob | undefined> {
  const row = await queryOne<IngestJobRow>("SELECT * FROM ingest_jobs WHERE id = ?", [id]).catch(
    () => undefined,
  )
  return row ? toJob(row) : undefined
}

/** Pending count for health/debug (never throws: degradation over failure). */
export async function countPendingIngestJobs(): Promise<number> {
  try {
    const row = await queryOne<{ n: number }>(
      "SELECT COUNT(*) AS n FROM ingest_jobs WHERE status IN ('pending','running')",
    )
    return Number(row?.n ?? 0)
  } catch {
    return 0
  }
}

/**
 * Edad en segundos del job pendiente MÁS VIEJO (los `running` cuentan como
 * pendientes: también están esperando salir del lock). Es la latencia real de
 * la ingesta — durante el incidente del 2026-10-01 `pending` valía 80 y no
 * decía nada, porque no distingue "encolado" de "colgado". `null` = vacío.
 */
export async function oldestPendingIngestAgeSeconds(): Promise<number | null> {
  const row = await queryOne<{ oldest: string | null }>(
    "SELECT MIN(created_at) AS oldest FROM ingest_jobs WHERE status IN ('pending','running')",
  ).catch(() => undefined)
  if (!row?.oldest) return null
  const ageMs = Date.now() - new Date(row.oldest).getTime()
  return Number.isFinite(ageMs) && ageMs >= 0 ? Math.round(ageMs / 1000) : 0
}

/**
 * Jobs `running` que superan la ventana stale: NO son trabajo en curso, son
 * cuelgues (o un worker muerto a mitad de un claim). El claim no avanza la
 * planilla mientras exista uno, así que cada segundo acá es un segundo de
 * cola parada para toda esa planilla. Se lee antes de reclaimer para poder
 * loguear QUÉ se liberó.
 */
export async function listStaleRunningIngestJobs(
  nowMs: number = Date.now(),
): Promise<Array<{ id: string; planilla: string; startedAt: string }>> {
  const cutoff = new Date(nowMs - INGEST_JOB_STALE_RUNNING_MS).toISOString()
  return query<{ id: string; planilla: string; started_at: string }>(
    "SELECT id, planilla, started_at FROM ingest_jobs WHERE status = 'running' AND started_at IS NOT NULL AND started_at < ? ORDER BY started_at ASC",
    [cutoff],
  )
    .catch(() => [])
    .then((rows) =>
      rows.map((row) => ({ id: row.id, planilla: row.planilla, startedAt: row.started_at })),
    )
}

/**
 * Reclaims orphaned running jobs (worker died mid-claim) back to pending so
 * the next claim picks them up. Attempts already count the stale run against
 * the retry budget — a job that keeps crashing still ends in error.
 *
 * Devuelve cuántos liberó y loguea QUÉ liberó (id corto + planilla): es la
 * única traza en el log del worker de cuándo se desbloqueó una planilla.
 */
export async function reclaimStaleIngestJobs(nowMs: number = Date.now()): Promise<number> {
  const stale = await listStaleRunningIngestJobs(nowMs)
  const cutoff = new Date(nowMs - INGEST_JOB_STALE_RUNNING_MS).toISOString()
  const reclaimed = await mutate(
    "UPDATE ingest_jobs SET status = 'pending', started_at = NULL WHERE status = 'running' AND started_at IS NOT NULL AND started_at < ?",
    [cutoff],
  ).catch(() => 0)
  if (reclaimed > 0) {
    const freed = stale
      .slice(0, reclaimed)
      .map((job) => `${job.id.slice(0, 8)}(${job.planilla})@${job.startedAt.slice(11, 19)}`)
      .join(", ")
    console.warn(
      `[ingest-jobs] reclaim: ${reclaimed} job(s) colgados -> pending: ${freed || "detalle no disponible"}`,
    )
  }
  return reclaimed
}

/**
 * Claims the oldest pending job whose planilla has no running job (per-planilla
 * lock: the same planilla never processes twice in parallel, since pushes are
 * idempotent by content but recompute overlaps would race). Global FIFO across
 * planillas. Atomic under parallel lanes (see claimIngestJobRow): the
 * conditional UPDATE is the ownership decision — libsql/Turso is
 * SQLite-family, so there is no FOR UPDATE SKIP LOCKED (pg-only).
 */
export async function claimNextIngestJob(): Promise<IngestJob | undefined> {
  return claimNextIngestJobExcluding([])
}

/**
 * Same as claimNextIngestJob but skips planillas with a lane already draining
 * in this process (the worker's per-planilla in-flight set). The DB-level
 * NOT IN running guard still applies on top, so this stays correct across
 * processes/restarts.
 */
export async function claimNextIngestJobExcluding(
  excludedPlanillas: readonly string[],
): Promise<IngestJob | undefined> {
  const excluded = [...new Set(excludedPlanillas)].filter((p) => p.trim().length > 0)
  const exclusion =
    excluded.length > 0 ? `AND planilla NOT IN (${excluded.map(() => "?").join(", ")})` : ""
  const next = await queryOne<IngestJobRow>(
    `SELECT * FROM ingest_jobs
      WHERE status = 'pending'
        AND planilla NOT IN (SELECT planilla FROM ingest_jobs WHERE status = 'running')
        ${exclusion}
      ORDER BY created_at ASC LIMIT 1`,
    excluded,
  ).catch(() => undefined)
  if (!next) return undefined
  return claimIngestJobRow(next)
}

/**
 * Claims the oldest pending job of ONE planilla (per-planilla lane drain).
 * Returns undefined when nothing is pending or the planilla already has a
 * running job elsewhere.
 */
export async function claimNextIngestJobForPlanilla(
  planilla: string,
): Promise<IngestJob | undefined> {
  const next = await queryOne<IngestJobRow>(
    `SELECT * FROM ingest_jobs
      WHERE status = 'pending'
        AND planilla = ?
        AND planilla NOT IN (SELECT planilla FROM ingest_jobs WHERE status = 'running')
      ORDER BY created_at ASC LIMIT 1`,
    [planilla],
  ).catch(() => undefined)
  if (!next) return undefined
  return claimIngestJobRow(next)
}

/**
 * Atomically marks a pending row running. The UPDATE is the ownership
 * decision: it only succeeds while the row is still pending AND no other job
 * of the same planilla is running. The NOT EXISTS clause closes the race
 * where two lanes SELECT different rows of the same planilla before either
 * UPDATE lands. affected === 0 means a concurrent lane won — never return a
 * job this lane does not own (the re-read alone could hand back a row
 * another lane just claimed).
 */
async function claimIngestJobRow(next: IngestJobRow): Promise<IngestJob | undefined> {
  const now = new Date().toISOString()
  const affected = await mutate(
    `UPDATE ingest_jobs SET status = 'running', started_at = ?, attempts = attempts + 1
      WHERE id = ? AND status = 'pending'
        AND NOT EXISTS (
          SELECT 1 FROM ingest_jobs AS other
          WHERE other.status = 'running'
            AND other.planilla = ?
            AND other.id <> ?
        )`,
    [now, next.id, next.planilla, next.id],
  ).catch(() => 0)
  if (affected === 0) return undefined
  const claimed = await queryOne<IngestJobRow>("SELECT * FROM ingest_jobs WHERE id = ?", [next.id])
  if (!claimed || claimed.status !== "running") return undefined
  return toJob(claimed)
}

/** Marks the job terminal (done/error) with a truncated human-readable result. */
export async function completeIngestJob(id: string, ok: boolean, result: string): Promise<void> {
  await mutate("UPDATE ingest_jobs SET status = ?, finished_at = ?, result = ? WHERE id = ?", [
    ok ? "done" : "error",
    new Date().toISOString(),
    result.slice(0, 500),
    id,
  ])
}

/**
 * Records a transient failure: requeues to pending until the attempts budget
 * runs out, then marks error. Backoff is the poll interval itself (the drain
 * only runs every INGEST_POLL_MS), so a failing job retries at most once per
 * tick, INGEST_JOB_MAX_ATTEMPTS times total.
 */
export async function failIngestJob(id: string, result: string): Promise<void> {
  const job = await getIngestJob(id)
  if (!job) return
  if (job.attempts >= INGEST_JOB_MAX_ATTEMPTS) {
    await completeIngestJob(id, false, `reintentos agotados (${job.attempts}): ${result}`)
    return
  }
  await mutate("UPDATE ingest_jobs SET status = 'pending', started_at = NULL, result = ? WHERE id = ?", [
    result.slice(0, 500),
    id,
  ])
}

/** Latest jobs, newest first (status polling / debugging). */
export async function listIngestJobs(limit = 50): Promise<IngestJob[]> {
  const rows = await query<IngestJobRow>("SELECT * FROM ingest_jobs ORDER BY created_at DESC LIMIT ?", [
    limit,
  ])
  return rows.map(toJob)
}
