"use server"

import { revalidatePath } from "next/cache"

import type { TimeOff, TimeOffStatus, TimeOffType } from "@/lib/domain"
import { createTimeOff, deleteTimeOff, approveTimeOff, rejectTimeOff } from "@/lib/services/timeoff"
import {
  resolveManualPerson,
  tryProjectManualByMember,
  tryProjectManualPerson,
} from "@/lib/services/ausencias"
import { runActionResult, type ActionResult } from "@/lib/actions/result"
import { getCurrentUserId } from "@/lib/auth"

type CreateInput = { memberId: string; startDate: string; endDate: string; type: TimeOffType; note?: string; status?: TimeOffStatus }

function revalidate(): void {
  revalidatePath("/calendar")
  revalidatePath("/guardias")
  revalidatePath("/")
  revalidatePath("/members")
}

export async function requestTimeOffAction(input: CreateInput): Promise<ActionResult<TimeOff>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(() => createTimeOff(userId, input))
  if (result.ok) {
    revalidate()
    revalidatePath(`/members/${input.memberId}`)
    await tryProjectManualByMember(input.memberId)
  }
  return result
}

export async function approveTimeOffAction(id: string): Promise<ActionResult<TimeOff>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(() => approveTimeOff(userId, id))
  if (result.ok) {
    revalidate()
    await tryProjectManualByMember(result.data.memberId)
  }
  return result
}

export async function rejectTimeOffAction(id: string): Promise<ActionResult<TimeOff>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(() => rejectTimeOff(userId, id))
  if (result.ok) {
    revalidate()
    // Un rechazo puede sacar de circulación una ausencia ya publicada.
    await tryProjectManualByMember(result.data.memberId)
  }
  return result
}

export async function deleteTimeOffAction(id: string): Promise<ActionResult<null>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  // La persona se resuelve ANTES del delete: después la fila ya no existe y la
  // reconciliación no tendría a quién apuntar.
  const personId = await resolveManualPerson(id)
  const result = await runActionResult(async () => { await deleteTimeOff(userId, id); return null })
  if (result.ok) {
    revalidate()
    await tryProjectManualPerson(personId)
  }
  return result
}
