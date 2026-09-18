"use server"

/**
 * Server actions de feriados (PM) — crear/editar/cancelar feriados desde la
 * card "Feriados" de /pm/vacations. Solo la PM (role 'pm', mismo check que
 * requirePm). Patrón de lib/actions/vacations.ts: auth → validación → fn
 * dentro de runActionResult → revalidatePath en ok.
 */
import { revalidatePath } from "next/cache"

import { runActionResult, type ActionResult } from "@/lib/actions/result"
import { getCurrentUserId } from "@/lib/auth"
import {
  addHolidayRemoval,
  clearHolidayRemoval,
  removeHoliday,
  upsertHolidays,
} from "@/lib/db/repos/holidays-switch"
import { getUserById } from "@/lib/db/repos/users-switch"

/** Ventana del módulo de vacaciones (ENABLED_MONTHS 2026-10 → 2027-08). */
const HOLIDAY_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const HOLIDAY_MIN_DATE = "2026-10-01"
const HOLIDAY_MAX_DATE = "2027-08-31"

/** Auth PM: devuelve el userId solo si la sesión es del PM, si no null. */
async function currentPmUserId(): Promise<string | null> {
  const userId = await getCurrentUserId()
  if (!userId) return null
  const user = await getUserById(userId)
  return user?.role === "pm" ? userId : null
}

/** Valida formato ISO y ventana habilitada de una fecha de feriado. */
function isValidHolidayDate(date: string): boolean {
  return HOLIDAY_DATE_RE.test(date) && date >= HOLIDAY_MIN_DATE && date <= HOLIDAY_MAX_DATE
}

function revalidateHolidayPaths(): void {
  revalidatePath("/pm/vacations")
  revalidatePath("/vacations")
  revalidatePath("/mis-tareas/vacaciones")
}

/**
 * Crea o edita un feriado (upsert con source 'manual'): el sync diario no lo
 * pisa y, si la fecha estaba cancelada, se rehabilita (clearHolidayRemoval).
 */
export async function upsertHolidayAction(date: string, name: string): Promise<ActionResult<{ date: string }>> {
  const userId = await currentPmUserId()
  if (!userId) return { ok: false, error: "No autorizado." }
  if (!isValidHolidayDate(date)) return { ok: false, error: "Fecha inválida." }
  const cleanName = name.trim() || "Feriado"

  const result = await runActionResult(async () => {
    await upsertHolidays([{ date, name: cleanName, type: "feriado", source: "manual" }])
    await clearHolidayRemoval(date)
    return { date }
  })
  if (result.ok) revalidateHolidayPaths()
  return result
}

/**
 * Cancela un feriado: lo borra de la tabla y registra la fecha en
 * holiday_removals para que el sync diario no lo vuelva a insertar.
 */
export async function removeHolidayAction(date: string): Promise<ActionResult<null>> {
  const userId = await currentPmUserId()
  if (!userId) return { ok: false, error: "No autorizado." }
  if (!isValidHolidayDate(date)) return { ok: false, error: "Fecha inválida." }

  const result = await runActionResult(async () => {
    await removeHoliday(date)
    await addHolidayRemoval(date)
    return null
  })
  if (result.ok) revalidateHolidayPaths()
  return result
}
