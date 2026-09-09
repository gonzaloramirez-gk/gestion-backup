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
import { addDays, isISODate, toArgWeekday, todayISO } from "@/lib/domain/date"
import { listLicensesWeek } from "@/lib/services/peopleforce"
import type { LicensesWeekDay } from "@/lib/services/peopleforce"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/** Rango sano de navegación: ±8 semanas desde la actual. */
export const LICENSES_WEEK_OFFSET_MIN = -8
export const LICENSES_WEEK_OFFSET_MAX = 8

/**
 * Parsea `?offset=`: null (ausente) → 0; entero válido → clampeado a
 * [MIN, MAX]; cualquier otra cosa (texto, decimal, vacío) → null (400).
 */
export function parseLicensesWeekOffset(raw: string | null): number | null {
  if (raw === null) return 0
  if (!/^-?\d+$/.test(raw)) return null
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed)) return null
  return Math.min(LICENSES_WEEK_OFFSET_MAX, Math.max(LICENSES_WEEK_OFFSET_MIN, parsed))
}

/**
 * Lunes ISO de la semana a `offset` semanas de la que contiene a `today`
 * (seam para tests deterministas; default = hoy ART real).
 */
export function resolveLicensesWeekStart(offset: number, today: string = todayISO()): string {
  const anchor = isISODate(today) ? today : todayISO()
  const monday = addDays(anchor, -toArgWeekday(new Date(`${anchor}T12:00:00Z`)))
  return addDays(monday, offset * 7)
}

/** Payload { offset, days } sin auth (seam testeable offline contra la DB). */
export async function getLicensesWeek(offset: number): Promise<{ offset: number; days: LicensesWeekDay[] }> {
  const days = await listLicensesWeek(resolveLicensesWeekStart(offset))
  return { offset, days }
}

export async function GET(request: Request): Promise<Response> {
  const { searchParams } = new URL(request.url)
  const offset = parseLicensesWeekOffset(searchParams.get("offset"))
  if (offset === null) {
    return Response.json({ error: "offset inválido: debe ser un número entero de semanas." }, { status: 400 })
  }
  await requirePm()
  return Response.json(await getLicensesWeek(offset))
}
