import { checkRateLimit, RATE_LIMIT_DEFAULT_WINDOW_MS } from "@/lib/services/rate-limit";
import { captchaPublicToken, respondCaptchaPublic } from "@/lib/services/captcha-public";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/public/captcha — dashboard público de captcha (solo lectura).
 *
 * La lógica vive en `respondCaptchaPublic` (compartida con el server del VPS,
 * que es la superficie que usa producción). Acá sólo quedan el transporte HTTP,
 * el rate limit por IP y el parseo del request.
 *
 * Default: HOY en hora ART (un solo día). El rango `?desde=&hasta=` sólo se usa
 * si el consumidor lo pide explícitamente; un rango inválido, invertido o más
 * largo que el tope responde 400 con el motivo, nunca un recorte silencioso.
 *
 * Contrato y decisiones en `odd/tasks/captcha-public-dashboard.md`.
 */

/** Límite por IP antes de comparar el secreto: corta el abuso barato. */
const RATE_LIMIT_MAX_PER_MINUTE = 30;

/** IP del cliente desde los headers del proxy (mismo criterio que /api/analytics). */
function clientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "";
  return forwarded || request.headers.get("x-real-ip")?.trim() || "unknown";
}

export async function GET(request: Request): Promise<Response> {
  const limit = checkRateLimit(`captcha-public:${clientIp(request)}`, {
    max: RATE_LIMIT_MAX_PER_MINUTE,
    windowMs: RATE_LIMIT_DEFAULT_WINDOW_MS,
  });
  if (!limit.allowed) {
    return Response.json(
      { ok: false, error: "Demasiadas solicitudes." },
      {
        status: 429,
        headers: {
          "Cache-Control": "no-store",
          "Retry-After": String(Math.max(1, Math.ceil(limit.retryAfterMs / 1000))),
        },
      },
    );
  }

  const response = await respondCaptchaPublic({
    token: captchaPublicToken(request),
    searchParams: new URL(request.url).searchParams,
  });
  return Response.json(response.body, { status: response.status, headers: response.headers });
}
