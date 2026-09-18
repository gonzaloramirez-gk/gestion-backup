"use server"

import { revalidatePath } from "next/cache"

import { mark, unmark, getAttendanceByDate } from "@/lib/services/attendance"
import { runActionResult, type ActionResult } from "@/lib/actions/result"
import { getCurrentUserId } from "@/lib/auth"
import { getUserById } from "@/lib/db/repos/users-switch"
import type { Attendance } from "@/lib/domain"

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
