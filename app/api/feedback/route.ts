import type { EvaluationAreaId } from "@/lib/db/schema"
import type { NewTrackingEvaluation, NewTrackingTask } from "@/lib/db/repos/tracking"
import { getApiFeedbackRequest, insertApiFeedbackRequest } from "@/lib/db/repos/api-tokens-switch"
import { getMemberByPersonInCelula } from "@/lib/db/repos/members-switch"
import { getPersonByEmail } from "@/lib/db/repos/people-switch"
import { normalizeIp } from "@/lib/ip"
import { authenticateApiToken } from "@/lib/services/api-tokens"
import { checkRateLimit } from "@/lib/services/rate-limit"
import { createTrackingRecord } from "@/lib/services/tracking"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * POST /api/feedback — endpoint externo para que un supervisor cree feedback
 * (tracking records) de sus miembros.
 *
 * Auth: `Authorization: Bearer <token>` o `x-api-token: <token>`. El token
 * resuelve el tenant (users.id); sin token válido → 401 (fail-closed).
 *
 * Body `{ email, contentHtml?, content?, recordDate?, evaluations?, tasks? }`.
 * El email resuelve persona → member del tenant (404 si falta alguno). El
 * contenido reusa `createTrackingRecord` (sanitiza el HTML y valida). Con el
 * header `Idempotency-Key`, un reintento devuelve el `recordId` ya creado.
 *
 * Rate limit en memoria: por IP ANTES de auth (protege el lookup del token) y
 * por tenant DESPUÉS de auth. Excedido → 429 con `Retry-After` (segundos).
 *
 * Solo POST: Next responde 405 al resto de los métodos.
 */
export async function POST(request: Request): Promise<Response> {
  // Límite por IP ANTES de auth: corta el abuso antes del lookup del token.
  const ipLimit = checkRateLimit(`ip:${clientIp(request)}`)
  if (!ipLimit.allowed) return rateLimitedResponse(ipLimit.retryAfterMs)

  const auth = await authenticateApiToken(request)
  if (!auth) return errorResponse("No autorizado.", 401)

  // Límite por tenant DESPUÉS de auth: un supervisor no agota su propia cuota.
  const tenantLimit = checkRateLimit(`tenant:${auth.userId}`)
  if (!tenantLimit.allowed) return rateLimitedResponse(tenantLimit.retryAfterMs)

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return errorResponse("Cuerpo inválido: JSON malformado.", 400)
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return errorResponse("Cuerpo inválido.", 422)
  }
  const payload = body as Record<string, unknown>

  try {
    const idempotencyKey = request.headers.get("idempotency-key")?.trim() ?? ""
    if (idempotencyKey) {
      const existing = await getApiFeedbackRequest(auth.userId, idempotencyKey)
      if (existing) return Response.json({ ok: true, recordId: existing.recordId })
    }

    const email = typeof payload.email === "string" ? payload.email.trim() : ""
    if (!email) throw new FeedbackError("El email es obligatorio.", 422)

    const person = await getPersonByEmail(email)
    if (!person) throw new FeedbackError("No existe una persona con ese email.", 404)

    const member = await getMemberByPersonInCelula(person.id, auth.userId)
    if (!member) throw new FeedbackError("El usuario no pertenece a este supervisor.", 404)

    const record = await createTrackingRecord(auth.userId, {
      memberId: member.id,
      contentHtml: buildContentHtml(payload.contentHtml, payload.content),
      recordDate: parseRecordDate(payload.recordDate),
      evaluations: toEvaluations(payload.evaluations),
      tasks: toTasks(payload.tasks),
    })

    if (idempotencyKey) {
      await insertApiFeedbackRequest({
        userId: auth.userId,
        idempotencyKey,
        recordId: record.id,
      })
    }
    return Response.json({ ok: true, recordId: record.id })
  } catch (error) {
    if (error instanceof FeedbackError) return errorResponse(error.message, error.status)
    // Errores de validación del service (comentario/fecha/área/score) → 422.
    return errorResponse(error instanceof Error ? error.message : "Solicitud inválida.", 422)
  }
}

/** Error de request con status HTTP explícito. */
class FeedbackError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

function errorResponse(message: string, status: number): Response {
  return Response.json({ ok: false, error: message }, { status })
}

/** IP del cliente desde los headers del proxy (`x-forwarded-for`, si no `x-real-ip`). */
function clientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? ""
  const raw = forwarded || request.headers.get("x-real-ip")?.trim() || ""
  return normalizeIp(raw) ?? (raw || "unknown")
}

/** 429 con `Retry-After` (segundos) — mismo mensaje que la ingesta. */
function rateLimitedResponse(retryAfterMs: number): Response {
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000))
  return Response.json(
    { ok: false, error: "Demasiados pedidos, reintentá en un minuto." },
    { status: 429, headers: { "retry-after": String(seconds) } },
  )
}

/**
 * `contentHtml` manda si viene; si no, `content` (texto plano) se escapa y se
 * envuelve en un párrafo. Vacío deja que el service rechace el comentario.
 */
function buildContentHtml(rawHtml: unknown, rawText: unknown): string {
  if (typeof rawHtml === "string" && rawHtml.trim()) return rawHtml
  if (typeof rawText === "string" && rawText.trim()) {
    return `<p>${escapeHtml(rawText.trim())}</p>`
  }
  return ""
}

function parseRecordDate(raw: unknown): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== "string") {
    throw new FeedbackError("La fecha debe usar el formato YYYY-MM-DD.", 422)
  }
  return raw
}

function toEvaluations(raw: unknown): NewTrackingEvaluation[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) throw new FeedbackError("Las evaluaciones deben ser un arreglo.", 422)
  return raw.map((entry) => {
    const item = (entry ?? {}) as Record<string, unknown>
    return {
      areaId: item.areaId as EvaluationAreaId,
      score: toNumber(item.score),
      maxScore: optionalNumber(item.maxScore),
      weight: optionalNumber(item.weight),
    }
  })
}

function toTasks(raw: unknown): NewTrackingTask[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) throw new FeedbackError("Las tareas deben ser un arreglo.", 422)
  return raw.map((entry) => {
    const item = (entry ?? {}) as Record<string, unknown>
    return {
      title: typeof item.title === "string" ? item.title : "",
      description: typeof item.description === "string" ? item.description : undefined,
      progress: optionalNumber(item.progress),
    }
  })
}

function toNumber(value: unknown): number {
  return typeof value === "number" ? value : Number(value)
}

function optionalNumber(value: unknown): number | undefined {
  if (value === undefined) return undefined
  const parsed = toNumber(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** Escapa texto plano antes de envolverlo en HTML (nunca confiar en el input). */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}
