/**
 * Worker-side async ingest intake (VPS/Dokploy): a lateral node:http server
 * with zero dependencies that moves the heavy Sheets push off Vercel.
 *
 * - POST /ingest/sheets validates the shared secret (constant-time, reused
 *   from sheets-ingest) + the body shape, enqueues, and answers 202 fast.
 * - GET /ingest/status?id= lets Apps Script poll the job (secret required).
 * - GET /health needs no secret (load-balancer / Dokploy checks).
 * - Only those three paths exist; anything else is 404. Basic per-IP
 *   sliding-window rate limiting. The secret and full bodies are never logged:
 *   logs carry only the short id + planilla + counts.
 *
 * The drain loop (drainIngestQueue) runs the existing ingestSheetPush
 * pipeline per claimed job and marks done/error — best-effort, never throws.
 * Explicit user pushes are processed even outside isWorkTime (unlike the
 * scheduled pull sync): the push IS the schedule.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"

import {
  claimNextIngestJob,
  claimNextIngestJobForPlanilla,
  completeIngestJob,
  countPendingIngestJobs,
  enqueueIngestJob,
  failIngestJob,
  getIngestJob,
  reclaimStaleIngestJobs,
  type IngestJob,
} from "@/lib/db/repos/ingest-jobs-switch"
import {
  SheetsIngestError,
  assertIngestSecret,
  ingestSheetPush,
  validateIngestBody,
} from "@/lib/services/sheets-ingest"

/** Port for the lateral intake: explicit INGEST_PORT wins over generic PORT. */
export const INGEST_DEFAULT_PORT = 3001

export function resolveIngestPort(): number {
  const raw = process.env.INGEST_PORT ?? process.env.PORT ?? String(INGEST_DEFAULT_PORT)
  const port = Number(raw)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return INGEST_DEFAULT_PORT
  return port
}

/** Cap on the raw request body (a 2000-row batch fits comfortably below this). */
const MAX_BODY_BYTES = 10 * 1024 * 1024

/** Basic per-IP sliding window: 200 requests per 60s (push-friendly, abuse-hostile). */
const RATE_WINDOW_MS = 60_000
const RATE_MAX_HITS = 200

function statusOf(code: SheetsIngestError["code"]): number {
  switch (code) {
    case "UNAUTHORIZED":
      return 401
    case "FORBIDDEN":
      return 403
    case "TOO_LARGE":
      return 413
    case "NOT_FOUND":
      return 404
    case "CONFIG":
    case "INTERNAL":
      return 500
    default:
      return 400
  }
}

function log(...args: unknown[]): void {
  console.log(`[ingest-intake ${new Date().toISOString()}]`, ...args)
}

function shortId(id: string): string {
  return id.slice(0, 8)
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) })
  res.end(payload)
}

function sendIngestError(res: ServerResponse, error: unknown): void {
  if (error instanceof SheetsIngestError) {
    sendJson(res, statusOf(error.code), { ok: false, error: error.message })
    return
  }
  console.error("[ingest-intake] internal:", error instanceof Error ? error.message : String(error))
  sendJson(res, 500, { ok: false, error: "Error interno de ingesta." })
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += buf.length
    if (bytes > MAX_BODY_BYTES) {
      throw new SheetsIngestError(
        "TOO_LARGE",
        `Cuerpo demasiado grande: máximo ${MAX_BODY_BYTES} bytes.`,
      )
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString("utf8")
}

function clientIp(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? "unknown"
}

/** Single header value; repeated headers are rejected as missing (never trusted). */
function headerSecret(req: IncomingMessage): string | null {
  const value = req.headers["x-ingest-secret"]
  return typeof value === "string" ? value : null
}

async function handleEnqueue(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    assertIngestSecret(headerSecret(req))
    let json: unknown
    try {
      json = JSON.parse(await readBody(req))
    } catch (error) {
      if (error instanceof SheetsIngestError) throw error
      throw new SheetsIngestError("BAD_SHAPE", "Cuerpo inválido: JSON malformado.")
    }
    const body = validateIngestBody(json)
    const job = await enqueueIngestJob(body.planilla, body)
    log(`enqueue ${shortId(job.id)} planilla=${body.planilla} filas=${body.filas.length}`)
    sendJson(res, 202, { ok: true, id: job.id, status: job.status })
  } catch (error) {
    sendIngestError(res, error)
  }
}

async function handleStatus(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  try {
    assertIngestSecret(headerSecret(req))
    const id = (url.searchParams.get("id") ?? "").trim()
    if (!id) throw new SheetsIngestError("BAD_SHAPE", "Falta el parámetro id.")
    const job = await getIngestJob(id)
    if (!job) {
      sendJson(res, 404, { ok: false, error: "Job no encontrado." })
      return
    }
    // The payload is never echoed: polling only needs the outcome.
    sendJson(res, 200, {
      ok: true,
      id: job.id,
      status: job.status,
      attempts: job.attempts,
      result: job.result,
      createdAt: job.createdAt,
      finishedAt: job.finishedAt,
    })
  } catch (error) {
    sendIngestError(res, error)
  }
}

async function handleHealth(_req: IncomingMessage, res: ServerResponse): Promise<void> {
  sendJson(res, 200, { ok: true, pending: await countPendingIngestJobs() })
}

export type IngestServer = {
  server: Server
  port: number
}

/**
 * Starts the lateral intake server. Resolves once listening; request handling
 * is fully async and never blocks the sync-worker loop. The rate limiter is
 * per-instance state (no cross-test leakage).
 */
export async function startIngestServer(port: number = resolveIngestPort()): Promise<IngestServer> {
  const hits = new Map<string, number[]>()

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const method = (req.method ?? "GET").toUpperCase()
        const url = new URL(req.url ?? "/", "http://localhost")
        const ip = clientIp(req)
        const now = Date.now()
        const window = (hits.get(ip) ?? []).filter((t) => now - t < RATE_WINDOW_MS)
        window.push(now)
        hits.set(ip, window)
        if (window.length > RATE_MAX_HITS) {
          sendJson(res, 429, { ok: false, error: "Demasiados pedidos, reintentá en un minuto." })
          return
        }

        if (method === "GET" && url.pathname === "/health") {
          await handleHealth(req, res)
        } else if (method === "POST" && url.pathname === "/ingest/sheets") {
          await handleEnqueue(req, res)
        } else if (method === "GET" && url.pathname === "/ingest/status") {
          await handleStatus(req, res, url)
        } else {
          sendJson(res, 404, { ok: false, error: "No encontrado." })
        }
      } catch (error) {
        sendIngestError(res, error)
      }
    })()
  })

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, () => {
      server.off("error", reject)
      resolve()
    })
  })
  const address = server.address()
  const bound = typeof address === "object" && address ? address.port : port
  log(`listening on ${bound}`)
  return { server, port: bound }
}

// Deterministic failures (bad shape, unknown/archived planilla) go straight
// to error: retrying them on every tick would burn the attempts budget and
// the poll log for nothing. Only transient/internal failures requeue.
const TERMINAL_CODES: ReadonlySet<SheetsIngestError["code"]> = new Set([
  "BAD_SHAPE",
  "TOO_LARGE",
  "NOT_FOUND",
  "AMBIGUOUS",
  "ARCHIVED",
])

export type IngestDrainSummary = { processed: number; done: number; failed: number }

/**
 * Runs the existing ingestSheetPush pipeline for one already-claimed job and
 * marks it done/error. Shared by the sequential drain and the parallel lanes:
 * deterministic failures (bad shape, unknown/archived planilla) go straight
 * to error, only transient/internal failures requeue against the attempts
 * budget. Never throws (unexpected errors are recorded on the job).
 */
async function processClaimedIngestJob(
  job: IngestJob,
  summary: IngestDrainSummary,
): Promise<void> {
  try {
    const body = validateIngestBody(JSON.parse(job.payload) as unknown)
    const result = await ingestSheetPush(body)
    const outcome = `${result.insertadas} insertadas, ${result.fechasRecalculadas.length} fechas`
    await completeIngestJob(job.id, true, outcome)
    summary.done += 1
    log(`done ${shortId(job.id)} planilla=${body.planilla} ${outcome}`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    try {
      if (error instanceof SheetsIngestError && TERMINAL_CODES.has(error.code)) {
        await completeIngestJob(job.id, false, message)
      } else {
        await failIngestJob(job.id, message)
      }
    } catch {
      // Best-effort: the job stays running and is reclaimed when stale.
    }
    summary.failed += 1
    log(`error ${shortId(job.id)} planilla=${job.planilla}:`, message)
  }
}

/**
 * Claims jobs FIFO and runs the existing ingestSheetPush pipeline per job.
 * Best-effort: one job's failure never stops the drain nor the sync tick, and
 * this function never throws (unexpected errors are caught per job).
 * Sequential fallback: the worker normally drains via parallel per-planilla
 * lanes (drainIngestLaneFromJob) instead.
 */
export async function drainIngestQueue(): Promise<IngestDrainSummary> {
  const summary: IngestDrainSummary = { processed: 0, done: 0, failed: 0 }
  try {
    await reclaimStaleIngestJobs()
  } catch (error) {
    log("reclaim ERROR:", error instanceof Error ? error.message : String(error))
  }
  for (;;) {
    let job
    try {
      job = await claimNextIngestJob()
    } catch (error) {
      log("claim ERROR:", error instanceof Error ? error.message : String(error))
      return summary
    }
    if (!job) return summary
    summary.processed += 1
    await processClaimedIngestJob(job, summary)
  }
}

/**
 * Per-planilla lane drain: sequentially claims and processes pending jobs of
 * ONE planilla until none remain (unbounded per tick). Lanes for different
 * planillas run in parallel; the same planilla never runs twice — the worker
 * holds it in its in-flight set and the claim itself refuses a planilla with
 * a running job. Stale reclaim is the tick's job, not the lane's. Never
 * throws (per-job best-effort, claim errors end the lane).
 */
export async function drainIngestQueueForPlanilla(planilla: string): Promise<IngestDrainSummary> {
  const summary: IngestDrainSummary = { processed: 0, done: 0, failed: 0 }
  for (;;) {
    let job
    try {
      job = await claimNextIngestJobForPlanilla(planilla)
    } catch (error) {
      log("claim ERROR:", error instanceof Error ? error.message : String(error))
      return summary
    }
    if (!job) return summary
    summary.processed += 1
    await processClaimedIngestJob(job, summary)
  }
}

/**
 * One parallel lane seeded with an already-claimed job: processes it, then
 * keeps draining the rest of its planilla until empty. The worker runs one of
 * these per lane (up to INGEST_MAX_LANES) under Promise.all. Never throws.
 */
export async function drainIngestLaneFromJob(firstJob: IngestJob): Promise<IngestDrainSummary> {
  const summary: IngestDrainSummary = { processed: 0, done: 0, failed: 0 }
  summary.processed += 1
  await processClaimedIngestJob(firstJob, summary)
  const rest = await drainIngestQueueForPlanilla(firstJob.planilla)
  summary.processed += rest.processed
  summary.done += rest.done
  summary.failed += rest.failed
  return summary
}
