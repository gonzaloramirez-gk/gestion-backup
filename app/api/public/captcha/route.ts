import { todayISO } from "@/lib/domain/date";
import { resolveCaptchaPublicRange } from "@/lib/domain/captcha-public";
import { checkRateLimit, RATE_LIMIT_DEFAULT_WINDOW_MS } from "@/lib/services/rate-limit";
import {
  assertCaptchaPublicSecret,
  captchaPublicToken,
  getCaptchaPublicPayload,
} from "@/lib/services/captcha-public";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/public/captcha — dashboard público de captcha (solo lectura).
 *
 * Default: HOY en hora ART (un solo día). El rango `?desde=&hasta=` sólo se usa
 * si el consumidor lo pide explícitamente; un rango inválido, invertido o más
 * largo que el tope responde 400 con el motivo, nunca un recorte silencioso.
 *
 * Lo consume un Worker de Cloudflare cada 10 minutos en horario laboral, y ese
 * Worker es el único que conoce `CAPTCHA_PUBLIC_SECRET`. No hay cookie de
 * sesión: el proxy deja pasar esta ruta y el handler decide (401/403 JSON), así
 * que un 307 a /login nunca rompe el contrato.
 *
 * Respuesta: `{ generatedAt, range, totals, ranking }`. Contrato completo en
 * `odd/tasks/captcha-public-dashboard.md`.
 */

/** Límite por IP antes de comparar el secreto: corta el abuso barato. */
const RATE_LIMIT_MAX_PER_MINUTE = 30;

/** IP del cliente desde los headers del proxy (mismo criterio que /api/analytics). */
function clientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "";
  return forwarded || request.headers.get("x-real-ip")?.trim() || "unknown";
}

function jsonError(status: number, error: string, headers: Record<string, string> = {}): Response {
  return Response.json({ ok: false, error }, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

export async function GET(request: Request): Promise<Response> {
  const limit = checkRateLimit(`captcha-public:${clientIp(request)}`, {
    max: RATE_LIMIT_MAX_PER_MINUTE,
    windowMs: RATE_LIMIT_DEFAULT_WINDOW_MS,
  });
  if (!limit.allowed) {
    return jsonError(429, "Demasiadas solicitudes.", {
      "Retry-After": String(Math.max(1, Math.ceil(limit.retryAfterMs / 1000))),
    });
  }

  const auth = assertCaptchaPublicSecret(captchaPublicToken(request));
  if (!auth.ok) return jsonError(auth.status, auth.error);

  const params = new URL(request.url).searchParams;
  const range = resolveCaptchaPublicRange(
    { desde: params.get("desde"), hasta: params.get("hasta") },
    todayISO(),
  );
  if (!range.ok) return jsonError(400, range.error);

  try {
    const payload = await getCaptchaPublicPayload(range.desde, range.hasta);
    // `no-store` a propósito, igual que /api/analytics/*: el CDN de Vercel cachea
    // las respuestas de Function con `s-maxage` usando la URL (y `Vary`) como
    // clave, y `x-api-token` no participa — el 200 autenticado quedaría servido
    // a cualquiera que pegue sin header. La cadencia real (10 min) ya la fija el
    // consumidor y el Worker cachea en memoria por isolate.
    return Response.json(payload, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return jsonError(500, "No se pudieron leer las estadísticas.");
  }
}
