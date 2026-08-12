"use server"

import { revalidatePath } from "next/cache"

import { runActionResult, type ActionResult } from "@/lib/actions/result"
import { getCurrentUserId } from "@/lib/auth"
import {
  assignTasks,
  buildSummary,
  celulaByPersonIndex,
  createBankTaskForUser,
  deleteBankTaskForUser,
  updateBankTaskForUser,
  type CreateBankTaskInput,
} from "@/lib/services/daily-tasks"
import { getMemberById, type StoredMember } from "@/lib/db/repos/members"
import { mutate, queryOne } from "@/lib/db/query"
import type { PersonRow } from "@/lib/db/schema"

function revalidate(): void {
  revalidatePath("/daily-tasks")
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** Validate and normalize an email (null clears the link). */
export function parseMemberEmail(raw: string | null): string | null {
  const email = raw?.trim() || null
  if (email && !EMAIL_PATTERN.test(email)) {
    throw new Error("El email no es válido.")
  }
  return email ? email.toLowerCase() : null
}

export async function createBankTaskAction(input: CreateBankTaskInput): Promise<ActionResult<{ id: string }>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(async () => {
    const task = await createBankTaskForUser(userId, input)
    return { id: task.id }
  })
  if (result.ok) revalidate()
  return result
}

export async function updateBankTaskAction(
  id: string,
  patch: { title?: string; link?: string; description?: string | null; scope?: "shared" | "private" },
): Promise<ActionResult<null>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(async () => {
    const updated = await updateBankTaskForUser(userId, id, patch)
    if (!updated) throw new Error("La tarea no existe o no tenés permiso para editarla.")
    return null
  })
  if (result.ok) revalidate()
  return result
}

export async function deleteBankTaskAction(id: string): Promise<ActionResult<null>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(async () => {
    const deleted = await deleteBankTaskForUser(userId, id)
    if (!deleted) throw new Error("La tarea no existe o no tenés permiso para eliminarla.")
    return null
  })
  if (result.ok) revalidate()
  return result
}

export async function assignTasksAction(input: {
  taskId: string
  personIds: string[]
  assignDate: string
}): Promise<ActionResult<{ assigned: number; skipped: number }>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(() => assignTasks(userId, input))
  if (result.ok) revalidate()
  return result
}

/**
 * Manual person-email link (design D8 "manual link"): sets people.google_email
 * for the person linked to a member of the current supervisor's roster, so
 * future logins match by email. Regex-validated; null clears it.
 */
export async function updateMemberEmailAction(memberId: string, rawEmail: string | null): Promise<ActionResult<{ email: string | null }>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(async () => {
    const member: StoredMember | undefined = await getMemberById(userId, memberId)
    if (!member || !member.personId) {
      throw new Error("El miembro no existe o no tiene persona vinculada.")
    }
    const email = parseMemberEmail(rawEmail)
    const person = await queryOne<PersonRow>("SELECT * FROM people WHERE id = ?", [member.personId])
    if (!person) throw new Error("La persona vinculada no existe.")
    await mutate("UPDATE people SET google_email = ? WHERE id = ?", [email, member.personId])
    return { email }
  })
  if (result.ok) revalidate()
  return result
}

/** Day summary + celula index for the supervisor/PM date views. */
export async function getDaySummaryAction(
  assignDate: string,
): Promise<ActionResult<{ summary: Awaited<ReturnType<typeof buildSummary>>; celulaByPerson: Record<string, string[]> }>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  return runActionResult(async () => {
    const [summary, celulaByPerson] = await Promise.all([buildSummary(assignDate), celulaByPersonIndex()])
    return { summary, celulaByPerson }
  })
}
