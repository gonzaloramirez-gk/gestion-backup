import { listActiveInitiatives } from "@/lib/db/repos/initiatives-switch"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch"
import {
  analyticsError,
  authorizeAnalyticsApi,
  optionalCelulaParam,
  resolveAnalyticsRange,
} from "@/lib/services/analytics-api"
import { getAnalyticsActivityScope } from "@/lib/services/initiative-times"
import { getAllTasks } from "@/lib/services/tasks"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * GET /api/analytics/scope — actividad REAL del rango (espejo del selector
 * inteligente de /analytics): qué iniciativas de plataforma y qué planillas
 * tuvieron trabajo, y qué usuarios trabajaron — con nombre, para descubrir
 * qué consultar en /api/analytics/times sin conocer los ids internos.
 * Fuente: agregado persistido `initiative_user_time_days` (106), cero crudos.
 *
 * Auth: token de API de la casa (mismo sistema que /api/feedback) —
 * `Authorization: Bearer <token>` o `x-api-token`. Rate limit por IP + token.
 * Contrato completo: docs/api-analytics.md.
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
    const { range } = rangeResult

    const celulaResult = optionalCelulaParam(params)
    if (!celulaResult.ok) return celulaResult.response
    const { celula } = celulaResult

    const [members, tasks, initiatives] = await Promise.all([
      listMembersGlobalWithPerson(),
      getAllTasks(),
      listActiveInitiatives(),
    ])
    const activity = await getAnalyticsActivityScope({ range, celula, roster: members })

    // Ids crudos (schema_id / taskId): se pasan tal cual a `times`
    // (`schema=` / `task=`), sin traducciones intermedias.
    const iniciativas = [
      ...initiatives
        .filter((row) => activity.schemaIds.has(row.schema_id))
        .map((row) => ({ id: row.schema_id, nombre: row.name, fuente: "plataforma" as const })),
      ...tasks
        .filter((task) => activity.sheetTaskIds.has(task.id))
        .map((task) => ({ id: task.id, nombre: task.title, fuente: "planilla" as const })),
    ].sort((a, b) => a.fuente.localeCompare(b.fuente) || a.nombre.localeCompare(b.nombre, "es"))

    const usuarios = members
      .filter((member) => activity.memberIds.has(member.id))
      .map((member) => ({
        memberId: member.id,
        nombre: member.displayName ?? member.name,
        celula: member.celula ?? null,
      }))
      .sort((a, b) => a.nombre.localeCompare(b.nombre, "es"))

    return Response.json(
      { ok: true, rango: range, celula, iniciativas, usuarios },
      { headers: { "Cache-Control": "no-store" } },
    )
  } catch (error) {
    console.error("[analytics-api] /scope falló:", error instanceof Error ? error.message : String(error))
    return analyticsError(500, "Error interno.")
  }
}
