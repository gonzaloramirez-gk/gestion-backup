/**
 * Helpers del API de analíticas de solo lectura (`/api/analytics/*`).
 *
 * - Auth: los MISMOS tokens de API de la casa (`authenticateApiToken` — hash
 *   sha256 persistido, el valor en claro existe solo al crearlo con
 *   `scripts/create-api-token.ts`). Acepta `Authorization: Bearer <token>` o
 *   `x-api-token`. Fail-closed: sin token válido → 401.
 * - Rate limit en dos fases (patrón de /api/feedback): por IP ANTES de auth
 *   (protege el lookup del token) y por token DESPUÉS de auth. Limiter en
 *   memoria de la casa — per instancia, la misma limitación documentada del
 *   intake y del feedback.
 * - Validación compartida del rango: fechas ISO reales, invertido = 400 y
 *   tope de `API_RANGE_MAX_DAYS` días (respuestas bounded sobre hrana/Turso —
 *   lección del incidente prod 2026-10-13).
 */
import { addDays, isISODate, todayISO } from "@/lib/domain/date"
import { normalizeIp } from "@/lib/ip"
import { authenticateApiToken } from "@/lib/services/api-tokens"
import { checkRateLimit, RATE_LIMIT_DEFAULT_MAX, RATE_LIMIT_DEFAULT_WINDOW_MS } from "@/lib/services/rate-limit"

/** Máximo de días por consulta (todas las respuestas quedan acotadas). */
export const API_RANGE_MAX_DAYS = 92

export type AnalyticsApiAuthResult =
  | { ok: true; userId: string; remaining: number }
  | { ok: false; response: Response }

/** Respuesta JSON de error del API: shape estable `{ ok:false, error }`, no-store. */
export function analyticsError(status: number, error: string, headers: Record<string, string> = {}): Response {
  return Response.json({ ok: false, error }, { status, headers: { "Cache-Control": "no-store", ...headers } })
}

/** IP del cliente desde los headers del proxy (mismo criterio que /api/feedback). */
function clientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? ""
  const raw = forwarded || request.headers.get("x-real-ip")?.trim() || ""
  return normalizeIp(raw) ?? (raw || "unknown")
}

/** 429 con `Retry-After` (segundos) — mismo mensaje que la casa. */
function rateLimitedResponse(retryAfterMs: number): Response {
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000))
  return analyticsError(429, "Demasiados pedidos, reintentá en un minuto.", {
    "retry-after": String(seconds),
  })
}

/**
 * Autoriza un request del API: rate limit por IP, token de API válido y rate
 * limit por token. Cuando falla devuelve la respuesta lista para retornar
 * (401/429); nunca incluye el token en la respuesta.
 */
export async function authorizeAnalyticsApi(
  request: Request,
  options: { max?: number; windowMs?: number; nowMs?: number } = {},
): Promise<AnalyticsApiAuthResult> {
  const max = options.max ?? RATE_LIMIT_DEFAULT_MAX
  const windowMs = options.windowMs ?? RATE_LIMIT_DEFAULT_WINDOW_MS

  // Límite por IP ANTES de auth: corta el abuso antes del lookup del token.
  const ipLimit = checkRateLimit(`analytics-ip:${clientIp(request)}`, { max, windowMs, nowMs: options.nowMs })
  if (!ipLimit.allowed) return { ok: false, response: rateLimitedResponse(ipLimit.retryAfterMs) }

  const auth = await authenticateApiToken(request)
  if (!auth) return { ok: false, response: analyticsError(401, "No autorizado.") }

  // Límite por token DESPUÉS de auth: cada consumidor no agota su propia cuota.
  const tokenLimit = checkRateLimit(`analytics-user:${auth.userId}`, { max, windowMs, nowMs: options.nowMs })
  if (!tokenLimit.allowed) return { ok: false, response: rateLimitedResponse(tokenLimit.retryAfterMs) }

  return { ok: true, userId: auth.userId, remaining: tokenLimit.remaining }
}

export type AnalyticsRangeResult =
  | { ok: true; range: { desde: string; hasta: string } }
  | { ok: false; response: Response }

/**
 * Resuelve y valida `?desde=&hasta=` (default: hoy): fechas ISO reales, rango
 * no invertido y a lo sumo `API_RANGE_MAX_DAYS` días. A diferencia del
 * `resolveDateRange` de las páginas, acá NO se clampa en silencio: un rango
 * inválido responde 400 con el motivo.
 */
export function resolveAnalyticsRange(params: URLSearchParams): AnalyticsRangeResult {
  const desde = params.get("desde")?.trim() || todayISO()
  const hasta = params.get("hasta")?.trim() || desde
  if (!isISODate(desde)) {
    return { ok: false, response: analyticsError(400, "Parámetro `desde` inválido: usá YYYY-MM-DD.") }
  }
  if (!isISODate(hasta)) {
    return { ok: false, response: analyticsError(400, "Parámetro `hasta` inválido: usá YYYY-MM-DD.") }
  }
  if (hasta < desde) {
    return { ok: false, response: analyticsError(400, "Rango invertido: `hasta` es anterior a `desde`.") }
  }
  if (hasta > addDays(desde, API_RANGE_MAX_DAYS - 1)) {
    return { ok: false, response: analyticsError(400, `Rango máximo: ${API_RANGE_MAX_DAYS} días por consulta.`) }
  }
  return { ok: true, range: { desde, hasta } }
}

/** `?celula=` opcional: trim + tope defensivo de largo (400 si excede). */
export function optionalCelulaParam(
  params: URLSearchParams,
): { ok: true; celula: string | null } | { ok: false; response: Response } {
  const celula = params.get("celula")?.trim() || null
  if (celula && celula.length > 64) {
    return { ok: false, response: analyticsError(400, "Parámetro `celula` demasiado largo.") }
  }
  return { ok: true, celula }
}
