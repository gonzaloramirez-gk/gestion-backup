"use server"

import { revalidatePath } from "next/cache"

import { mark, unmark, getAttendanceByDate } from "@/lib/services/attendance"
import {
  getPersonJustificationOnDate,
  justifyAbsence,
  justifyLate,
  justifyPersonOnDate,
  markAttendanceForPersonOnDate,
  unjustifyAbsence,
  unjustifyLate,
  unjustifyPersonOnDate,
} from "@/lib/services/attendance"
import { runActionResult, type ActionResult } from "@/lib/actions/result"
import { getCurrentUserId } from "@/lib/auth"
import { getUserById } from "@/lib/db/repos/users-switch"
import { getMemberById } from "@/lib/db/repos/members-switch"
import { isISODate } from "@/lib/domain/date"
import {
  isAttendanceJustificationType,
  type Attendance,
  type AttendanceJustification,
  type AttendanceJustificationKind,
  type AttendanceJustificationType,
} from "@/lib/domain"

const PATHS = ["/", "/members", "/asistencias"]

function revalidateAtt(memberId: string): void {
  for (const path of PATHS) revalidatePath(path)
  revalidatePath(`/members/${memberId}`)
}

export async function markAttendanceAction(memberId: string): Promise<ActionResult<null>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(async () => { await mark(userId, memberId); return null })
  if (result.ok) revalidateAtt(memberId)
  return result
}

export async function unmarkAttendanceAction(memberId: string): Promise<ActionResult<null>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(async () => { await unmark(userId, memberId); return null })
  if (result.ok) revalidateAtt(memberId)
  return result
}

/**
 * Justifica la inasistencia de hoy de un member propio (texto libre + tipo
 * predefinido). Valida que el member pertenezca al supervisor.
 */
export async function justifyAbsenceAction(
  memberId: string,
  type: string,
  motive: string,
): Promise<ActionResult<null>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(async () => {
    if (!isAttendanceJustificationType(type)) throw new Error("Tipo de justificación inválido.")
    const cleanMotive = (motive ?? "").trim()
    if (!cleanMotive) throw new Error("Escribí el motivo de la inasistencia.")
    const member = await getMemberById(userId, memberId)
    if (!member) throw new Error("El miembro no existe en tu célula.")
    await justifyAbsence(userId, memberId, type, cleanMotive)
    return null
  })
  if (result.ok) revalidateAtt(memberId)
  return result
}

/** Anula la justificación de inasistencia de hoy de un member propio. */
export async function unjustifyAbsenceAction(memberId: string): Promise<ActionResult<null>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(async () => {
    const member = await getMemberById(userId, memberId)
    if (!member) throw new Error("El miembro no existe en tu célula.")
    await unjustifyAbsence(memberId)
    return null
  })
  if (result.ok) revalidateAtt(memberId)
  return result
}

/**
 * Justifica el ingreso tardío de hoy de un member propio (solo motivo). Valida
 * que el member pertenezca al supervisor.
 */
export async function justifyLateAction(memberId: string, motive: string): Promise<ActionResult<null>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(async () => {
    const cleanMotive = (motive ?? "").trim()
    if (!cleanMotive) throw new Error("Escribí el motivo del ingreso tardío.")
    const member = await getMemberById(userId, memberId)
    if (!member) throw new Error("El miembro no existe en tu célula.")
    await justifyLate(userId, memberId, cleanMotive)
    return null
  })
  if (result.ok) {
    revalidateAtt(memberId)
    revalidatePmPaths()
  }
  return result
}

/** Anula la justificación de ingreso tardío de hoy de un member propio. */
export async function unjustifyLateAction(memberId: string): Promise<ActionResult<null>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(async () => {
    const member = await getMemberById(userId, memberId)
    if (!member) throw new Error("El miembro no existe en tu célula.")
    await unjustifyLate(memberId)
    return null
  })
  if (result.ok) {
    revalidateAtt(memberId)
    revalidatePmPaths()
  }
  return result
}

// ---------------------------------------------------------------------------
// PM — administración cross-tenant desde la card de ausentes (migration 109)
// ---------------------------------------------------------------------------

async function requirePmUserId(): Promise<string | null> {
  const userId = await getCurrentUserId()
  if (!userId) return null
  const user = await getUserById(userId)
  return user?.role === "pm" ? userId : null
}

/** Marca la asistencia de una persona (todos sus members) en una fecha. PM-only. */
export async function pmMarkAttendanceAction(
  personId: string,
  date: string,
): Promise<ActionResult<null>> {
  const pmId = await requirePmUserId()
  if (!pmId) return { ok: false, error: "Solo la Project Manager puede marcar asistencia de otras células." }
  if (!isISODate(date ?? "")) return { ok: false, error: "Fecha inválida." }
  const result = await runActionResult(async () => {
    await markAttendanceForPersonOnDate(personId, date)
    return null
  })
  if (result.ok) revalidatePmPaths()
  return result
}

/** Justifica la inasistencia de una persona en una fecha. PM-only. */
export async function pmJustifyAbsenceAction(
  personId: string,
  date: string,
  type: string,
  motive: string,
): Promise<ActionResult<null>> {
  return pmJustifyPersonAction(personId, date, "absence", type, motive)
}

/** Justifica el ingreso tardío de una persona en una fecha (solo motivo). PM-only. */
export async function pmJustifyLateAction(
  personId: string,
  date: string,
  motive: string,
): Promise<ActionResult<null>> {
  return pmJustifyPersonAction(personId, date, "late", null, motive)
}

async function pmJustifyPersonAction(
  personId: string,
  date: string,
  kind: AttendanceJustificationKind,
  type: string | null,
  motive: string,
): Promise<ActionResult<null>> {
  const pmId = await requirePmUserId()
  if (!pmId) return { ok: false, error: "Solo la Project Manager puede justificar asistencias de otras células." }
  if (!isISODate(date ?? "")) return { ok: false, error: "Fecha inválida." }
  const result = await runActionResult(async () => {
    // La inasistencia exige tipo predefinido; el tardío va solo con motivo.
    let resolvedType: AttendanceJustificationType | null = null
    if (kind === "absence") {
      if (!isAttendanceJustificationType(type)) throw new Error("Tipo de justificación inválido.")
      resolvedType = type
    }
    const cleanMotive = (motive ?? "").trim()
    if (!cleanMotive) throw new Error("Escribí el motivo de la justificación.")
    await justifyPersonOnDate(personId, date, kind, resolvedType, cleanMotive, pmId)
    return null
  })
  if (result.ok) revalidatePmPaths()
  return result
}

/** Anula la justificación de inasistencia de una persona en una fecha. PM-only. */
export async function pmUnjustifyAbsenceAction(
  personId: string,
  date: string,
): Promise<ActionResult<null>> {
  return pmUnjustifyPersonAction(personId, date, "absence")
}

/** Anula la justificación de ingreso tardío de una persona en una fecha. PM-only. */
export async function pmUnjustifyLateAction(
  personId: string,
  date: string,
): Promise<ActionResult<null>> {
  return pmUnjustifyPersonAction(personId, date, "late")
}

async function pmUnjustifyPersonAction(
  personId: string,
  date: string,
  kind: AttendanceJustificationKind,
): Promise<ActionResult<null>> {
  const pmId = await requirePmUserId()
  if (!pmId) return { ok: false, error: "Solo la Project Manager puede anular justificaciones de otras células." }
  if (!isISODate(date ?? "")) return { ok: false, error: "Fecha inválida." }
  const result = await runActionResult(async () => {
    await unjustifyPersonOnDate(personId, date, kind)
    return null
  })
  if (result.ok) revalidatePmPaths()
  return result
}

/** Detalle de la justificación de inasistencia de una persona en una fecha. PM-only. */
export async function pmGetJustificationAction(
  personId: string,
  date: string,
): Promise<ActionResult<AttendanceJustification | null>> {
  const pmId = await requirePmUserId()
  if (!pmId) return { ok: false, error: "Solo la Project Manager puede consultar justificaciones de otras células." }
  if (!isISODate(date ?? "")) return { ok: false, error: "Fecha inválida." }
  return runActionResult(async () => (await getPersonJustificationOnDate(personId, date)) ?? null)
}

function revalidatePmPaths(): void {
  revalidatePath("/pm")
  revalidatePath("/")
}

/**
 * Asistencias de una fecha para el drill-down del PM (cross-tenant read).
 * Solo la cuenta PM puede pedir datos de otro supervisor; nunca muta nada.
 */
export async function getAttendanceForDateAction(
  targetUserId: string,
  date: string,
): Promise<ActionResult<Attendance[]>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const currentUser = await getUserById(userId)
  if (!currentUser || currentUser.role !== "pm") {
    return { ok: false, error: "Solo la Project Manager puede consultar asistencias de otros supervisores." }
  }
  const targetUser = await getUserById(targetUserId)
  if (!targetUser || targetUser.role !== "supervisor") {
    return { ok: false, error: "El supervisor objetivo no existe." }
  }
  return runActionResult(() => getAttendanceByDate(targetUserId, date))
}
