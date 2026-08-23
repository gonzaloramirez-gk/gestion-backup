"use server"

import { revalidatePath } from "next/cache"

import type { VacationRequest, VacationUserConfig, VacationBlockInput } from "@/lib/services/vacations"
import {
  approveVacationPm,
  approveVacationSupervisor,
  cancelVacation,
  editVacation,
  rejectVacationPm,
  rejectVacationSupervisor,
  requestVacation,
  updateVacationConfig,
} from "@/lib/services/vacations"
import { runActionResult, type ActionResult } from "@/lib/actions/result"
import { getCurrentPersonId, getCurrentUserId } from "@/lib/auth"

function revalidatePerson(): void {
  revalidatePath("/mis-tareas/vacaciones")
  revalidatePath("/mis-tareas")
}

// ---------------------------------------------------------------------------
// Persona (people) — self-service
// ---------------------------------------------------------------------------

export type RequestVacationInput = { memberId: string; blocks: VacationBlockInput[] }

export async function requestVacationAction(input: RequestVacationInput): Promise<ActionResult<VacationRequest>> {
  const personId = await getCurrentPersonId()
  if (!personId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(() => requestVacation(personId, input))
  if (result.ok) {
    revalidatePerson()
    revalidatePath("/vacations")
  }
  return result
}

export async function editVacationAction(
  requestId: string,
  input: RequestVacationInput,
): Promise<ActionResult<VacationRequest>> {
  const personId = await getCurrentPersonId()
  if (!personId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(() => editVacation(personId, requestId, input))
  if (result.ok) {
    revalidatePerson()
    revalidatePath("/vacations")
  }
  return result
}

export async function cancelVacationAction(requestId: string): Promise<ActionResult<null>> {
  const personId = await getCurrentPersonId()
  if (!personId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(async () => {
    await cancelVacation(personId, requestId)
    return null
  })
  if (result.ok) {
    revalidatePerson()
    revalidatePath("/vacations")
  }
  return result
}

// ---------------------------------------------------------------------------
// Supervisor de célula — aprobación (el primero cuenta, el resto no-op)
// ---------------------------------------------------------------------------

export async function approveVacationAction(requestId: string): Promise<ActionResult<VacationRequest>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(() => approveVacationSupervisor(userId, requestId))
  if (result.ok) {
    revalidatePath("/vacations")
    revalidatePath("/mis-tareas/vacaciones")
  }
  return result
}

export async function rejectVacationAction(
  requestId: string,
  reason?: string,
): Promise<ActionResult<VacationRequest>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(() => rejectVacationSupervisor(userId, requestId, reason))
  if (result.ok) {
    revalidatePath("/vacations")
    revalidatePath("/mis-tareas/vacaciones")
  }
  return result
}

// ---------------------------------------------------------------------------
// PM — aprobación en el drilldown
// ---------------------------------------------------------------------------

export async function approveVacationPmAction(requestId: string): Promise<ActionResult<VacationRequest>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(() => approveVacationPm(userId, requestId))
  if (result.ok) {
    revalidatePath("/pm")
    revalidatePath("/mis-tareas/vacaciones")
  }
  return result
}

export async function rejectVacationPmAction(
  requestId: string,
  reason?: string,
): Promise<ActionResult<VacationRequest>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(() => rejectVacationPm(userId, requestId, reason))
  if (result.ok) {
    revalidatePath("/pm")
    revalidatePath("/mis-tareas/vacaciones")
  }
  return result
}

// ---------------------------------------------------------------------------
// Config (antigüedad / máx bloques) — supervisor del member o PM
// ---------------------------------------------------------------------------

export async function updateVacationConfigAction(
  memberId: string,
  input: { seniorityYears: number; maxBlocks: number },
): Promise<ActionResult<VacationUserConfig>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(() => updateVacationConfig(userId, memberId, input))
  if (result.ok) {
    revalidatePath("/vacations")
    revalidatePath("/pm")
    revalidatePath("/mis-tareas/vacaciones")
  }
  return result
}