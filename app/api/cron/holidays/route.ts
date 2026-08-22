import { refreshHolidaysIfStale } from "@/lib/services/holidays"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * Refresco manual/fallback del cache de feriados (VR-6). El worker de la VPS
 * ya corre refreshHolidaysIfStale 1x/día; esta ruta queda para invocación
 * manual (curl con CRON_SECRET) y como respaldo si el worker no corre.
 * Protected by CRON_SECRET in production (patrón app/api/cron/sync).
 */
export async function GET(request: Request): Promise<Response> {
  const expected = process.env.CRON_SECRET
  const provided = request.headers.get("x-cron-secret") ?? request.headers.get("authorization")?.replace(/^Bearer\s+/i, "")
  const allowed = expected ? provided === expected : process.env.NODE_ENV !== "production"
  if (!allowed) {
    return Response.json({ error: "Unauthorized" }, { status: 401 })
  }

  const result = await refreshHolidaysIfStale({}, true)
  return Response.json({ ok: true, ...result })
}