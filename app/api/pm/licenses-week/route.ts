/**
 * GET /api/pm/licenses-week?offset=N — mini calendario navegable de
 * "Licencias de la semana" del dashboard PM.
 *
 * `offset` = semanas desde la actual (default 0, negativo = pasado). Debe ser
 * un entero; fuera de [MIN, MAX] se recorta (±8 ≈ 2 meses, dentro de la
 * ventana del espejo PF de +60d hacia adelante). Input malformado → 400.
 *
 * La validación corre ANTES del auth a propósito: el input malformado se
 * rechaza sin tocar auth ni DB y el shape de error es genérico (no filtra
 * nada). Respuesta: { offset, days } con el mismo shape de listLicensesWeek.
 */
import { requirePm } from "@/lib/auth-guard"
import { getLicensesWeek, parseLicensesWeekOffset } from "@/lib/services/pm-api"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export async function GET(request: Request): Promise<Response> {
  const { searchParams } = new URL(request.url)
  const offset = parseLicensesWeekOffset(searchParams.get("offset"))
  if (offset === null) {
    return Response.json({ error: "offset inválido: debe ser un número entero de semanas." }, { status: 400 })
  }
  await requirePm()
  return Response.json(await getLicensesWeek(offset))
}
