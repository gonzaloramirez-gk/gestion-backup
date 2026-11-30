/**
 * Seams puros y auth-free de las rutas PM (`/api/pm/*`).
 *
 * Viven acá, fuera de `route.ts`, porque Next 16 valida que un route module
 * sólo exporte handlers y config (`dynamic`, `runtime`, `maxDuration`, etc.).
 * Los tests los importan de este módulo; las rutas los consumen igual.
 */
import { addDays, isISODate, toArgWeekday, todayISO } from "@/lib/domain/date"
import { parseReprimandFields, type ReprimandFields } from "@/lib/domain/reprimands"
import { listLicensesWeek, type LicensesWeekDay } from "@/lib/services/peopleforce"

export type ApercibimientoInput = ReprimandFields & {
  personId: string
}

/**
 * Valida un body de apercibimiento (pure, auth-free seam para tests).
 * Requeridos: personId, fecha ISO y motivo no vacío (=500).
 */
export function parseApercibimientoInput(
  body: unknown,
): { ok: true; value: ApercibimientoInput } | { ok: false; error: string } {
  if (typeof body !== "object" || body === null) {
    return { ok: false, error: "Cuerpo inválido: se esperaba un objeto JSON." }
  }
  const record = body as Record<string, unknown>
  const personId = typeof record.personId === "string" ? record.personId.trim() : ""
  if (!personId) {
    return { ok: false, error: "Persona requerida." }
  }
  const fields = parseReprimandFields({ date: record.date, note: record.note })
  if (!fields.ok) {
    return fields
  }
  return { ok: true, value: { personId, ...fields.value } }
}

export type SanctionInput = {
  personId: string
  startDate: string
  endDate: string
  note: string
}

const NOTE_MAX_LENGTH = 500

/**
 * Valida un body de sanción (pure, auth-free seam para tests).
 * Requeridos: personId, ISO desde/hasta con hasta >= desde, motivo no vacío.
 */
export function parseSanctionInput(
  body: unknown,
): { ok: true; value: SanctionInput } | { ok: false; error: string } {
  if (typeof body !== "object" || body === null) {
    return { ok: false, error: "Cuerpo inválido: se esperaba un objeto JSON." }
  }
  const record = body as Record<string, unknown>
  const personId = typeof record.personId === "string" ? record.personId.trim() : ""
  if (!personId) {
    return { ok: false, error: "Persona requerida." }
  }
  const startDate = typeof record.startDate === "string" ? record.startDate : ""
  if (!isISODate(startDate)) {
    return { ok: false, error: "Desde debe ser una fecha válida (AAAA-MM-DD)." }
  }
  const endDate = typeof record.endDate === "string" ? record.endDate : ""
  if (!isISODate(endDate)) {
    return { ok: false, error: "Hasta debe ser una fecha válida (AAAA-MM-DD)." }
  }
  if (endDate < startDate) {
    return { ok: false, error: "Hasta no puede ser anterior a Desde." }
  }
  const note = typeof record.note === "string" ? record.note.trim() : ""
  if (!note) {
    return { ok: false, error: "El motivo es obligatorio." }
  }
  if (note.length > NOTE_MAX_LENGTH) {
    return { ok: false, error: `El motivo no puede superar los ${NOTE_MAX_LENGTH} caracteres.` }
  }
  return { ok: true, value: { personId, startDate, endDate, note } }
}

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
export async function getLicensesWeek(
  offset: number,
): Promise<{ offset: number; days: LicensesWeekDay[] }> {
  const days = await listLicensesWeek(resolveLicensesWeekStart(offset))
  return { offset, days }
}
