/**
 * Worker-side async ingest intake (VPS/Dokploy): a lateral node:http server
 * with zero dependencies that moves the heavy Sheets push off Vercel.
 *
 * - POST /ingest/sheets validates the shared secret (constant-time, reused
 *   from sheets-ingest) + the body shape, enqueues, and answers 202 fast.
 * - GET /ingest/status?id= lets Apps Script poll the job (secret required).
 * - GET /health needs no secret (load-balancer / Dokploy checks).
 * - GET /captcha/stats sirve el dashboard externo de captcha: sólo lectura,
 *   secreto `CAPTCHA_PUBLIC_SECRET` y el mismo núcleo que la ruta de Next
 *   (`respondCaptchaPublic`), para que las dos superficies no diverjan.
 *   El proxy de Dokploy mapea `/` → 3001 SIN recortar prefijo (verificado:
 *   `/health` responde 200 y `/api/health` 404), así que la URL pública es
 *   `<host>/captcha/stats`, no `<host>/api/captcha/stats`.
 * - Only those paths exist; anything else is 404. Basic per-IP
 *   sliding-window rate limiting. The secret and full bodies are never logged:
 *   logs carry only the short id + planilla + counts.
 *
 * The drain loop (drainIngestQueue) runs the existing ingestSheetPush
 * pipeline per claimed job and marks done/error — best-effort, never throws.
 * Explicit user pushes are processed even outside isWorkTime (unlike the
 * scheduled pull sync): the push IS the schedule.
 *
 * The push NO LONGER recomputes (incidente 2026-10-01): sólo inserta y encola
 * las fechas tocadas. `drainRecomputeQueue` corre, una vez por tick del worker,
 * UN `recomputeTaskSheetDates` por tarea con la unión de las fechas pendientes
 * — el mismo agrupamiento que libera a la planilla del lock por planilla sin
 * que el lock tenga que cubrir el trabajo pesado.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"

import { captchaPublicTokenFrom, respondCaptchaPublic } from "@/lib/services/captcha-public"

import {
  claimNextIngestJob,
  claimNextIngestJobForPlanilla,
  completeIngestJob,
  countPendingIngestJobs,
  enqueueIngestJob,
  failIngestJob,
  getIngestJob,
  listStaleRunningIngestJobs,
  oldestPendingIngestAgeSeconds,
  reclaimStaleIngestJobs,
  type IngestJob,
} from "@/lib/db/repos/ingest-jobs-switch"
import {
  clearRecomputeDates,
  countRecomputeDates,
  listRecomputeCountsByTask,
  listRecomputeDates,
  listRecomputeTaskIds,
} from "@/lib/db/repos/task-recompute-queue-switch"
import { listSheetLastEndByTask } from "@/lib/db/repos/task-sheets-switch"
import { getTaskById, listAllTasksWithSheetUrl } from "@/lib/db/repos/tasks-switch"
import { argWallClockToEpochMs, isWorkTime, toArgDate } from "@/lib/domain/date"
import { recomputeTaskSheetDates } from "@/lib/services/task-sheets"
import type { SyncJobBudget } from "@/lib/services/sync-jobs"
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

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>, extraHeaders: Record<string, string> = {}): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    ...extraHeaders,
  })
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

/**
 * Salud por planilla: cuánto le falta a cada espejo y cuántas fechas esperan
 * recompute. Es la señal que faltaba el 2026-10-01: `pending` contaba jobs y
 * durante el incidente valía 80 sin distinguir "encolado" de "colgado", y
 * nadie podía ver que M6 llevaba horas sin recibir filas.
 *
 * `lagSeconds` = ahora − MAX(timestamp_end) de las filas de HOY. Sólo tiene
 * sentido dentro de la ventana laboral (`isWorkTime`): a las 3 de la mañana o
 * en finde todo planilla tiene lag y el número no informa nada, así que fuera
 * de ventana se omite entero en vez de publicar un falso positivo.
 *
 * `null` en `lagSeconds` = todavía no llegó ninguna fila con hora hoy (o la
 * planilla no pushes); `0` = está al día.
 */
async function sheetHealth(now: Date): Promise<Array<Record<string, unknown>>> {
  if (!isWorkTime(now)) return []
  const today = toArgDate(now.toISOString())
  const [tasks, lastEnds, dirtyByTask] = await Promise.all([
    listAllTasksWithSheetUrl().catch(() => []),
    listSheetLastEndByTask(today).catch(() => []),
    listRecomputeCountsByTask().catch(() => new Map<string, number>()),
  ])
  const lastEndByTask = new Map(lastEnds.map((row) => [row.taskId, row.lastEnd]))
  return tasks.map((task) => {
    const lastEnd = lastEndByTask.get(task.id) ?? null
    const lastEndMs = lastEnd ? argWallClockToEpochMs(lastEnd, now) : null
    const lagSeconds =
      lastEndMs === null ? null : Math.max(0, Math.round((now.getTime() - lastEndMs) / 1000))
    return {
      taskId: task.id,
      titulo: task.title,
      lastEnd,
      lagSeconds,
      dirtyDates: dirtyByTask.get(task.id) ?? 0,
    }
  })
}

/**
 * /health: sin secreto (lo consume el balanceador / Dokploy), best-effort.
 * `jobsColgados` se loguea con console.error SOLO cuando el conjunto cambia:
 * es un cuelgue real — el claim no deja avanzar la planilla — y merece estar en
 * la cola del log, pero el balanceador puede pegarle cada 10 s y el spam
 * escondería la señal.
 */
let loggedHangingJobs = ""
async function handleHealth(_req: IncomingMessage, res: ServerResponse): Promise<void> {
  const now = new Date()
  const [pending, pendingOldestAgeSeconds, dirtyDates, planillas, hanging] = await Promise.all([
    countPendingIngestJobs(),
    oldestPendingIngestAgeSeconds(),
    countRecomputeDates(),
    sheetHealth(now),
    listStaleRunningIngestJobs(),
  ])
  const hangingKey = hanging.map((job) => `${job.id}:${job.planilla}`).sort().join(",")
  if (hangingKey && hangingKey !== loggedHangingJobs) {
    loggedHangingJobs = hangingKey
    console.error(
      `[ingest-intake] ${hanging.length} job(s) running colgados: ${hanging
        .map((job) => `${shortId(job.id)}(${job.planilla})@${job.startedAt.slice(11, 19)}`)
        .join(", ")}`,
    )
  }
  sendJson(res, 200, {
    ok: true,
    pending,
    pendingOldestAgeSeconds,
    jobsColgados: hanging.length,
    dirtyDates,
    planillas,
    // Diagnóstico de notificaciones (2026-10-30): permite distinguir "el
    // worker no corre / no tiene Supabase / no tiene Slack" de "no había
    // baches" sin entrar a la VPS. Solo booleanos: nunca se expone el valor.
    notifications: {
      enabled: process.env.NOTIFICATIONS_ENABLED !== "false",
      slack: Boolean(process.env.SLACK_BOT_TOKEN?.trim()),
      supabase: Boolean(
        process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY,
      ),
      inWorkWindow: isWorkTime(now),
    },
  })
}

export type IngestServer = {
  server: Server
  port: number
}

/** Ruta del dashboard público. URL pública: `<host>/captcha/stats`. */
const CAPTCHA_STATS_PATH = "/captcha/stats"

/**
 * GET /captcha/stats — lectura pública de captcha para el dashboard externo.
 *
 * Delega en `respondCaptchaPublic` (el mismo núcleo que usa la ruta de Next) y
 * sólo traduce a node:http. Fail-closed igual que el resto: sin secreto no hay
 * datos. Un `x-api-token` repetido llega unido con ", " y no matchea → 403.
 */
async function handleCaptchaStats(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<void> {
  if (method !== "GET") {
    sendJson(res, 405, { ok: false, error: "Método no permitido." }, { "Cache-Control": "no-store" })
    return
  }

  const apiToken = req.headers["x-api-token"]
  const authorization = req.headers.authorization
  const response = await respondCaptchaPublic({
    token: captchaPublicTokenFrom(
      typeof authorization === "string" ? authorization : null,
      typeof apiToken === "string" ? apiToken : null,
    ),
    searchParams: url.searchParams,
  })
  sendJson(res, response.status, response.body, response.headers)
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
        } else if (url.pathname === CAPTCHA_STATS_PATH) {
          await handleCaptchaStats(req, res, url, method)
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
 * Corte del presupuesto de U3b: sin presupuesto nunca corta (comportamiento
 * del daemon). Con presupuesto corta si ya se alcanzó el cupo de unidades o si
 * venció el deadline — SIEMPRE se consulta ANTES de reclamar la próxima unidad,
 * así lo no procesado queda pendiente y reclamable por la próxima invocación.
 */
function ingestBudgetExhausted(
  budget: SyncJobBudget | undefined,
  processed: number,
): boolean {
  if (!budget) return false
  return processed >= budget.maxItems || Date.now() >= budget.deadlineAt
}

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
    const outcome = `${result.insertadas} insertadas, ${result.fechasRecalculadas.length} fechas encoladas`
    await completeIngestJob(job.id, true, outcome)
    summary.done += 1
    // Las colisiones en el log son la señal del incidente 2026-10-01: antes
    // salían 0 y las filas se perdían igual (el `INSERT OR IGNORE` las
    // descartaba en silencio y el job se marcaba done).
    const collisions =
      result.colisiones > 0 ? `, ${result.colisiones} colisiones (+${result.slotsReasignados} reasignadas)` : ""
    log(`done ${shortId(job.id)} planilla=${body.planilla} ${outcome}${collisions}`)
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
export async function drainIngestQueue(budget?: SyncJobBudget): Promise<IngestDrainSummary> {
  const summary: IngestDrainSummary = { processed: 0, done: 0, failed: 0 }
  try {
    await reclaimStaleIngestJobs()
  } catch (error) {
    log("reclaim ERROR:", error instanceof Error ? error.message : String(error))
  }
  for (;;) {
    if (ingestBudgetExhausted(budget, summary.processed)) return summary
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
export async function drainIngestQueueForPlanilla(
  planilla: string,
  budget?: SyncJobBudget,
): Promise<IngestDrainSummary> {
  const summary: IngestDrainSummary = { processed: 0, done: 0, failed: 0 }
  for (;;) {
    if (ingestBudgetExhausted(budget, summary.processed)) return summary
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
export async function drainIngestLaneFromJob(
  firstJob: IngestJob,
  budget?: SyncJobBudget,
): Promise<IngestDrainSummary> {
  const summary: IngestDrainSummary = { processed: 0, done: 0, failed: 0 }
  // El primer job YA fue reclamado por el caller (que chequeó el deadline antes
  // de reclamar): se procesa igual para no dejar un `running` colgado, y consume
  // una unidad del cupo del carril.
  summary.processed += 1
  await processClaimedIngestJob(firstJob, summary)
  // El resto de la planilla respeta el cupo restante. Sin presupuesto, el camino
  // es exactamente el de hoy: `drainIngestQueueForPlanilla` sin techo.
  const remaining =
    budget === undefined
      ? undefined
      : { deadlineAt: budget.deadlineAt, maxItems: budget.maxItems - summary.processed }
  if (remaining && remaining.maxItems <= 0) return summary
  const rest = await drainIngestQueueForPlanilla(firstJob.planilla, remaining)
  summary.processed += rest.processed
  summary.done += rest.done
  summary.failed += rest.failed
  return summary
}

export type RecomputeDrainSummary = { tasks: number; dates: number; failed: number }

/**
 * Tareas con un recompute en curso en ESTE proceso.
 *
 * POR QUÉ hace falta el guard: `recomputeTaskSheetDates` no es paralelizable
 * dentro de una misma tarea. Sus tres escrituras anchas son leer-todo-Después-
 * reemplazar-todo sobre el conjunto completo de la tarea:
 *   - `refreshSheetInitiativeMetrics` → `replaceInitiativeUserMetrics`
 *     (DELETE + INSERT de TODAS las métricas de la planilla, leídas de todos
 *     los `task_daily_stats` de la tarea),
 *   - `persistSheetExcessBuckets` → `replaceGapExcessBucketsForTaskDates`
 *     (DELETE por task+fechas + INSERT de los frescos),
 *   - `refreshTaskSheetDerivedPayload` (merge de las fechas afectadas + upsert).
 * Dos recomputes simultáneos de la misma tarea se pisan y el último en escribir
 * deja fuera al otro: el resultado es un agregado incompleto, es decir
 * EXACTAMENTE el falso negativo que estamos arreglando. Con el set, la segunda
 * pasada simplemente salta la tarea y la vuelve a tomar en el próximo tick (las
 * fechas siguen encoladas).
 *
 * El guard es in-process a propósito (es el mismo patrón que
 * `ingestInFlightByPlanilla` del worker). El drain corre en el worker, único
 * proceso que consume la cola.
 */
const recomputeInFlightByTask = new Set<string>()

/**
 * Drain coalescido de la cola de recompute (092).
 *
 * POR TAREA, POR TICK: agrupa TODAS las fechas pendientes de la tarea y corre
 * UN `recomputeTaskSheetDates` con la unión. Ese agrupamiento es el corazón
 * del arreglo del incidente 2026-10-01: 1.800 jobs de M6 en 9 h pasaban por 1
 * recompute cada uno; con la unión por fecha el día se cierra en ~1 por tarea
 * (las fechas se repiten entre pushes, así que una persona que trabaja todo el
 * día es UNA fila en la cola, no cientos).
 *
 * Sólo borra las fechas cuando el recompute terminó OK: un fallo deja la cola
 * intacta y reintenta en el siguiente tick (best-effort, nunca tira). La tarea
 * inexistente o archivada sí se limpia — no hay nada que recalcular y mantener
 * la fila en la cola sería un error reintentado para siempre.
 *
 * Presupuesto (U3b): la unidad es la tarea-fecha. Sin presupuesto, una tarea se
 * recalcula con TODAS sus fechas en UNA llamada (la coalescencia de hoy) y el
 * bucle no cambia. Con presupuesto, se toma sólo el prefijo de fechas que entra
 * en `maxItems`, se limpia SÓLO ese prefijo y el resto queda encolado para la
 * próxima invocación; además se chequea el deadline antes de cada tarea.
 */
export async function drainRecomputeQueue(
  budget?: SyncJobBudget,
): Promise<RecomputeDrainSummary> {
  const summary: RecomputeDrainSummary = { tasks: 0, dates: 0, failed: 0 }
  let taskIds: string[]
  try {
    taskIds = await listRecomputeTaskIds()
  } catch (error) {
    log("recompute-queue ERROR:", error instanceof Error ? error.message : String(error))
    return summary
  }
  for (const taskId of taskIds) {
    // Deadline/cupo ANTES de tomar la próxima unidad. Sin presupuesto es un
    // no-op y el camino queda igual al de hoy.
    if (budget && (summary.dates >= budget.maxItems || Date.now() >= budget.deadlineAt)) return summary
    if (recomputeInFlightByTask.has(taskId)) continue
    recomputeInFlightByTask.add(taskId)
    try {
      const dates = await listRecomputeDates(taskId)
      if (dates.length === 0) continue
      // `getTaskById` y no `resolveIngestTask`: la cola guarda task ids (el
      // push ya resolvió título→tarea), así que el lookup por id es exacto y
      // evita el listTasks() completo del resolver por título.
      const task = await getTaskById(taskId)
      if (!task || task.archivedAt) {
        log(`recompute: task ${shortId(taskId)} borrada/archivada, ${dates.length} fechas descartadas`)
        await clearRecomputeDates(taskId, dates)
        continue
      }
      // Sin presupuesto: `limit` = todas las fechas → un solo recompute con la
      // unión, idéntico a hoy. Con presupuesto: el prefijo que entra en el cupo.
      const limit = budget ? Math.max(0, budget.maxItems - summary.dates) : dates.length
      if (limit === 0) return summary
      const chunk = limit >= dates.length ? dates : dates.slice(0, limit)
      await recomputeTaskSheetDates(task, chunk)
      // Sólo se limpia lo efectivamente procesado.
      await clearRecomputeDates(taskId, chunk)
      summary.tasks += 1
      summary.dates += chunk.length
      // Si quedó cola de esta tarea, el cupo se agotó: el resto espera.
      if (chunk.length < dates.length) return summary
    } catch (error) {
      summary.failed += 1
      log("recompute ERROR:", error instanceof Error ? error.message : String(error))
      // Sin clear: las fechas se reintentan en el próximo tick.
    } finally {
      recomputeInFlightByTask.delete(taskId)
    }
  }
  return summary
}
