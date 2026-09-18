/** Member use cases per tenant. */
import { cache } from "react"

import type { Member, MemberStatus } from "@/lib/domain"
import { todayISO } from "@/lib/domain/date"
import { getMemberById as getMemberByIdRepo, insertMember, listMembers, searchMembers, updateMember } from "@/lib/db/repos/members-switch"
import type { StoredMember } from "@/lib/db/repos/members-switch"
import { setPersonEmail } from "@/lib/db/repos/people-switch"

const memoList = cache((userId: string) => listMembers(userId))
const memoById = cache((userId: string, id: string) => getMemberByIdRepo(userId, id))

export type CreateMemberInput = { name: string; role: string; status?: MemberStatus; joinedAt: string; displayColor?: string; notes?: string; email?: string | null }
export type UpdateMemberInput = { name?: string; role?: string; status?: MemberStatus; joinedAt?: string; displayColor?: string | null; notes?: string | null; email?: string | null }

export async function getMembers(userId: string): Promise<StoredMember[]> {
  const members = await memoList(userId)
  // La plantilla siempre se muestra en orden alfabético (A→Z) por nombre,
  // sin importar el orden de alta en la DB. Cubre panel, asistencias y miembros.
  return [...members].sort((a, b) => a.name.localeCompare(b.name, "es"))
}
export async function getMember(userId: string, id: string): Promise<Member | undefined> { return memoById(userId, id) }

export async function createMember(userId: string, input: CreateMemberInput): Promise<Member> {
  const member = await insertMember(userId, { ...input, status: input.status ?? "active", role: input.role || "", joinedAt: input.joinedAt || todayISO() })
  await applyEmail(userId, member.id, input.email)
  return member
}

export async function editMember(userId: string, id: string, patch: UpdateMemberInput): Promise<Member | undefined> {
  const current = await getMemberByIdRepo(userId, id)
  if (!current) return undefined
  const member = await updateMember(userId, id, { name: patch.name ?? current.name, role: patch.role ?? current.role, status: patch.status ?? current.status, joinedAt: patch.joinedAt ?? current.joinedAt, displayColor: patch.displayColor === null ? undefined : patch.displayColor ?? current.displayColor, notes: patch.notes === null ? undefined : patch.notes ?? current.notes })
  await applyEmail(userId, id, patch.email)
  return member
}

/**
 * Persist the corporate email on the person linked to this member (the
 * auto-match/backfill links members to people by normalized name). When the
 * member has no person yet (homonym NULL), the email is skipped silently —
 * it will apply once the person gets linked.
 */
async function applyEmail(userId: string, memberId: string, email: string | null | undefined): Promise<void> {
  if (email === undefined) return
  const member = await getMemberByIdRepo(userId, memberId)
  if (member?.personId) {
    await setPersonEmail(member.personId, email?.trim() || null)
  }
}

export async function searchMembersByQuery(userId: string, query: string): Promise<Member[]> {
  return searchMembers(userId, query)
}
