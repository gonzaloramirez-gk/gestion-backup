/**
 * Async ingest job queue (migration 079) — mirror of the weekend_sync_requests
 * pattern (lib/db/repos/weekend.ts): the worker sidecar enqueues Sheets pushes
 * (fast 202) and the drain loop consumes them via ingestSheetPush.
 *
 * Conventions (same as the other repos): snake_case rows, camelCase domain,
 * randomUUID ids. Single worker: SELECT + conditional UPDATE is enough, no
 * transactions needed.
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

/** A running job older than this is presumed orphaned (worker crash) and reclaimed. */
export const INGEST_JOB_STALE_RUNNING_MS = 10 * 60 * 1000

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
 * Reclaims orphaned running jobs (worker died mid-claim) back to pending so
 * the next claim picks them up. Attempts already count the stale run against
 * the retry budget — a job that keeps crashing still ends in error.
 */
export async function reclaimStaleIngestJobs(nowMs: number = Date.now()): Promise<number> {
  const cutoff = new Date(nowMs - INGEST_JOB_STALE_RUNNING_MS).toISOString()
  return mutate(
    "UPDATE ingest_jobs SET status = 'pending', started_at = NULL WHERE status = 'running' AND started_at IS NOT NULL AND started_at < ?",
    [cutoff],
  ).catch(() => 0)
}

/**
 * Claims the oldest pending job whose planilla has no running job (per-planilla
 * lock: the same planilla never processes twice in parallel, since pushes are
 * idempotent by content but recompute overlaps would race). Global FIFO across
 * planillas. Single worker: SELECT + conditional UPDATE suffices.
 */
export async function claimNextIngestJob(): Promise<IngestJob | undefined> {
  const next = await queryOne<IngestJobRow>(
    `SELECT * FROM ingest_jobs
      WHERE status = 'pending'
        AND planilla NOT IN (SELECT planilla FROM ingest_jobs WHERE status = 'running')
      ORDER BY created_at ASC LIMIT 1`,
  ).catch(() => undefined)
  if (!next) return undefined
  const now = new Date().toISOString()
  await mutate(
    "UPDATE ingest_jobs SET status = 'running', started_at = ?, attempts = attempts + 1 WHERE id = ? AND status = 'pending'",
    [now, next.id],
  )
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
