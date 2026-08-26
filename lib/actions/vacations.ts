"use server"

import { revalidatePath } from "next/cache"

import type { VacationRequest, VacationUserConfig, VacationBlockInput } from "@/lib/services/vacations"
import {
  approveVacationPm,
  approveVacationSupervisor,
  cancelVacationSupervisor,
  editVacationSupervisor,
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
// Persona (people) — solo CREACIÓN (los cambios los hace el supervisor)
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

// ---------------------------------------------------------------------------
// Supervisor de célula — aprobación + edición/cancelación (sin guard de 30
// días: el supervisor gestiona la célula; el primero que aprueba cuenta, el
// resto no-op)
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

export async function cancelVacationSupervisorAction(requestId: string): Promise<ActionResult<null>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(() => cancelVacationSupervisor(userId, requestId).then(() => null))
  if (result.ok) {
    revalidatePath("/vacations")
    revalidatePath("/mis-tareas/vacaciones")
  }
  return result
}

export async function editVacationSupervisorAction(
  requestId: string,
  blocks: VacationBlockInput[],
): Promise<ActionResult<VacationRequest>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(() => editVacationSupervisor(userId, requestId, blocks))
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