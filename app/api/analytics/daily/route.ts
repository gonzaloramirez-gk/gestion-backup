import {
  analyticsError,
  authorizeAnalyticsApi,
  optionalCelulaParam,
  resolveAnalyticsRange,
} from "@/lib/services/analytics-api"
import { getExclusiveDailyTimes } from "@/lib/services/exclusive-times"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * GET /api/analytics/daily — contrato de TIEMPOS EXCLUSIVOS (IRM Matcheador):
 * tiempo ATRIBUIDO EXCLUSIVO por persona/día/iniciativa, sin doble conteo,
 * con calidad explícita y metadatos de versión/actualización. Filas diarias
 * (los rangos NO agregan días); cap de 92 días, sin paginación (snapshot
 * único por consulta). Mismo sistema de tokens que el resto del API.
 *
 * Contrato completo: docs/api-analytics-daily.md.
 */
export async function GET(request: Request): Promise<Response> {
  try {
    // El auth va DENTRO del try: una falla de BD en el lookup del token cae
    // en el envelope 500 (con no-store), no en el error crudo del framework.
    const auth = await authorizeAnalyticsApi(request)
    if (!auth.ok) return auth.response

    const params = new URL(request.url).searchParams
    const rangeResult = resolveAnalyticsRange(params)
    if (!rangeResult.ok) return rangeResult.response

    const celulaResult = optionalCelulaParam(params)
    if (!celulaResult.ok) return celulaResult.response

    const usuario = params.get("usuario")?.trim() || null
    if (usuario && usuario.length > 128) {
      return analyticsError(400, "Parámetro `usuario` demasiado largo.")
    }

    const iniciativaRaw = params.get("iniciativa")?.trim() || null
    let iniciativa: { source: "supabase" | "sheet"; id: string } | null = null
    if (iniciativaRaw) {
      if (iniciativaRaw.length > 200) {
        return analyticsError(400, "Parámetro `iniciativa` demasiado largo.")
      }
      const parsed = parseIniciativaParam(iniciativaRaw)
      if (!parsed) {
        return analyticsError(
          400,
          "Parámetro `iniciativa` inválido: usá `plataforma:<schema_id>` o `planilla:<taskId>`.",
        )
      }
      iniciativa = parsed
    }

    const result = await getExclusiveDailyTimes({
      range: rangeResult.range,
      filters: { usuario, celula: celulaResult.celula, iniciativa },
    })

    return Response.json(
      { ok: true, ...result },
      { headers: { "Cache-Control": "no-store" } },
    )
  } catch (error) {
    console.error("[analytics-api] /daily falló:", error instanceof Error ? error.message : String(error))
    return analyticsError(500, "Error interno.")
  }
}

/** `plataforma:<schema_id>` | `planilla:<taskId>` (formato del contrato). */
function parseIniciativaParam(raw: string): { source: "supabase" | "sheet"; id: string } | null {
  if (raw.startsWith("plataforma:")) {
    const id = raw.slice("plataforma:".length).trim()
    return id ? { source: "supabase", id } : null
  }
  if (raw.startsWith("planilla:")) {
    const id = raw.slice("planilla:".length).trim()
    return id ? { source: "sheet", id } : null
  }
  return null
}
