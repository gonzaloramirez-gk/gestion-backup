"use server"

/**
 * Desactivar/reactivar la validación de una licencia PeopleForce (migration
 * 107) — supervisores (/calendar) y PM. Menos vacaciones: esas se gestionan
 * por su circuito y nunca se tocan desde acá.
 *
 * La fila del espejo queda intacta (el sync no la reactiva); la desactivación
 * vive en peopleforce_leave_cancellations y los lectores la excluyen del
 * bloqueo (assignTasks, badges, widget) mientras el calendario la muestra
 * marcada como desactivada.
 */
import { revalidatePath } from "next/cache"

import { runActionResult, type ActionResult } from "@/lib/actions/result"
import { getCurrentUserId } from "@/lib/auth"
import {
  cancelPeopleForceLeave,
  getPeopleForceLeaveById,
  reactivatePeopleForceLeave,
} from "@/lib/db/repos/peopleforce-switch"
import { getUserById } from "@/lib/db/repos/users-switch"
import { isDeactivatablePfLeaveType } from "@/lib/domain/timeoff"

/** Auth supervisor o PM: devuelve el userId, si no null. */
async function currentAllowedUserId(): Promise<string | null> {
  const userId = await getCurrentUserId()
  if (!userId) return null
  const user = await getUserById(userId)
  return user && (user.role === "supervisor" || user.role === "pm") ? userId : null
}

function revalidateCalendarPaths(): void {
  revalidatePath("/calendar")
  revalidatePath("/pm/vacations")
  revalidatePath("/pm", "layout")
}

/** Desactiva la validación de una licencia PF (menos vacaciones). */
export async function cancelPfLeaveValidationAction(pfId: string): Promise<ActionResult<{ pfId: string }>> {
  const userId = await currentAllowedUserId()
  if (!userId) return { ok: false, error: "No autorizado." }
  const cleanId = pfId.trim()
  if (!cleanId) return { ok: false, error: "Licencia inválida." }

  const leave = await getPeopleForceLeaveById(cleanId)
  if (!leave) return { ok: false, error: "Licencia no encontrada." }
  if (!isDeactivatablePfLeaveType(leave.leave_type)) {
    return { ok: false, error: "Las vacaciones no se pueden desactivar desde acá." }
  }

  const result = await runActionResult(async () => {
    await cancelPeopleForceLeave({ pfId: cleanId, cancelledBy: userId })
    return { pfId: cleanId }
  })
  if (result.ok) revalidateCalendarPaths()
  return result
}

/** Reactiva la validación de una licencia PF desactivada. */
export async function reactivatePfLeaveValidationAction(pfId: string): Promise<ActionResult<{ pfId: string }>> {
  const userId = await currentAllowedUserId()
  if (!userId) return { ok: false, error: "No autorizado." }
  const cleanId = pfId.trim()
  if (!cleanId) return { ok: false, error: "Licencia inválida." }

  const result = await runActionResult(async () => {
    await reactivatePeopleForceLeave(cleanId)
    return { pfId: cleanId }
  })
  if (result.ok) revalidateCalendarPaths()
  return result
}
