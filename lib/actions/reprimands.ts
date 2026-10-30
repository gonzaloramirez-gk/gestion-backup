"use server"

import { revalidatePath } from "next/cache"

import type { Reprimand } from "@/lib/domain"
import { parseReprimandFields } from "@/lib/domain/reprimands"
import {
  createReprimandForMember,
  deleteReprimandForMember,
  updateReprimandForMember,
} from "@/lib/services/reprimands"
import { runActionResult, type ActionResult } from "@/lib/actions/result"
import { getCurrentUserId } from "@/lib/auth"

export type CreateReprimandActionInput = {
  /** Miembro del tenant del supervisor (members.id). */
  memberId: string
  /** ISO date (YYYY-MM-DD). Sin fecha de fin. */
  date: string
  note: string
}

export type UpdateReprimandActionInput = CreateReprimandActionInput & {
  /** Apercibimiento a editar (reprimands.id). */
  id: string
}

export type DeleteReprimandActionInput = {
  memberId: string
  id: string
}

function revalidate(memberId: string): void {
  revalidatePath("/calendar")
  revalidatePath(`/members/${memberId}`)
}

/**
 * Carga de un apercibimiento por el supervisor, desde `/calendar` o desde la
 * vista dinámica del miembro. El miembro se valida contra el tenant de la
 * sesión; el registro se guarda contra la persona global (`people.id`).
 */
export async function createReprimandAction(
  input: CreateReprimandActionInput,
): Promise<ActionResult<Reprimand>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const memberId = typeof input.memberId === "string" ? input.memberId.trim() : ""
  if (!memberId) return { ok: false, error: "Miembro requerido." }
  const parsed = parseReprimandFields(input)
  if (!parsed.ok) return { ok: false, error: parsed.error }
  const result = await runActionResult(() =>
    createReprimandForMember(userId, memberId, parsed.value, userId),
  )
  if (result.ok) revalidate(memberId)
  return result
}

/** Edición (fecha + motivo) de un apercibimiento del roster del supervisor. */
export async function updateReprimandAction(
  input: UpdateReprimandActionInput,
): Promise<ActionResult<Reprimand>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const memberId = typeof input.memberId === "string" ? input.memberId.trim() : ""
  if (!memberId) return { ok: false, error: "Miembro requerido." }
  const id = typeof input.id === "string" ? input.id.trim() : ""
  if (!id) return { ok: false, error: "Apercibimiento requerido." }
  const parsed = parseReprimandFields(input)
  if (!parsed.ok) return { ok: false, error: parsed.error }
  const result = await runActionResult(() =>
    updateReprimandForMember(userId, memberId, id, parsed.value),
  )
  if (result.ok) revalidate(memberId)
  return result
}

/** Baja lógica de un apercibimiento del roster del supervisor. */
export async function deleteReprimandAction(
  input: DeleteReprimandActionInput,
): Promise<ActionResult<Reprimand>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const memberId = typeof input.memberId === "string" ? input.memberId.trim() : ""
  if (!memberId) return { ok: false, error: "Miembro requerido." }
  const id = typeof input.id === "string" ? input.id.trim() : ""
  if (!id) return { ok: false, error: "Apercibimiento requerido." }
  const result = await runActionResult(() => deleteReprimandForMember(userId, memberId, id, userId))
  if (result.ok) revalidate(memberId)
  return result
}
