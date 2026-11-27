/** Member use cases per tenant. */
import { cache } from "react"

import type { Member, MemberStatus } from "@/lib/domain"
import { todayISO } from "@/lib/domain/date"
import { getMemberById as getMemberByIdRepo, insertMember, listMembers, searchMembers, updateMember } from "@/lib/db/repos/members-switch"
import type { StoredMember } from "@/lib/db/repos/members-switch"
import { getPersonById, setPersonEmail } from "@/lib/db/repos/people-switch"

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
 * Persist the legacy matching email on the person linked to this member.
 *
 * Con identidad de plataforma (profileId no nulo) el email es de `profiles`:
 * el tracker no lo escribe ni lo pisa. El link manual queda solo para los
 * históricos sin profile, que siguen necesitando `people.google_email` para
 * el match de Google/planilla.
 */
async function applyEmail(userId: string, memberId: string, email: string | null | undefined): Promise<void> {
  if (email === undefined) return
  const member = await getMemberByIdRepo(userId, memberId)
  if (!member?.personId) return
  const person = await getPersonById(member.personId)
  if (!person || person.profileId) return
  await setPersonEmail(member.personId, email?.trim() || null)
}

export async function searchMembersByQuery(userId: string, query: string): Promise<Member[]> {
  return searchMembers(userId, query)
}
