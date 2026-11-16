/** Time-off use cases per tenant. */
import { cache } from "react"

import type { TimeOff, TimeOffStatus, TimeOffType } from "@/lib/domain"
import { addMonthsISO } from "@/lib/domain/timeoff"
import {
  deleteTimeOff as deleteTimeOffRepo,
  insertTimeOff,
  listSanctionsCovering,
  listTimeOffByMember,
  updateTimeOffStatus,
} from "@/lib/db/repos/timeoff-switch"
import { query } from "@/lib/db/query-switch"
import { listMembers } from "@/lib/db/repos/members-switch"
import { listMembersByPersonIds } from "@/lib/db/repos/members-switch"
import type { StoredMember } from "@/lib/db/repos/members-switch"
import { listSupervisorsForPm } from "@/lib/db/repos/users-switch"
import { isAusenciasSupported, listPublishedExternalIds } from "@/lib/db/repos/ausencias-drizzle"
import { getMembers } from "@/lib/services/members"
import { buildPeopleForceEntries } from "@/lib/services/peopleforce"
import { addDays, todayISO } from "@/lib/domain/date"

const memoByMember = cache((userId: string, memberId: string) => listTimeOffByMember(userId, memberId))

export type CreateTimeOffInput = { memberId: string; startDate: string; endDate: string; type: TimeOffType; note?: string; status?: TimeOffStatus }

export async function getTimeOffByMember(userId: string, memberId: string): Promise<TimeOff[]> { return memoByMember(userId, memberId) }

/**
 * All time-off entries for the tenant, newest first (REQ-5): manual `time_off`
 * ∪ PeopleForce mirror (source 'peopleforce', read-only, lazy-ensure 1x/día —
 * REQ-2). PF rows are `pf-<id>` and never editable; the manual domain is
 * untouched. Este es el merge point de las 3 superficies (calendario del
 * supervisor, calendario PM y drilldown PM) — gatekeeper MED-1.
 */
export async function listAllTimeOff(userId: string): Promise<TimeOff[]> {
  const members = await listMembers(userId)
  const results: TimeOff[] = []
  for (const m of members) {
    results.push(...(await memoByMember(userId, m.id)))
  }
  const pf = await buildPeopleForceEntries(members)
  return [...results, ...pf].sort((a, b) => b.startDate.localeCompare(a.startDate))
}

export async function createTimeOff(userId: string, input: CreateTimeOffInput): Promise<TimeOff> {
  return insertTimeOff(userId, { memberId: input.memberId, startDate: input.startDate, endDate: input.endDate, type: input.type, note: input.note, status: input.status })
}

export async function approveTimeOff(userId: string, id: string): Promise<TimeOff> {
  const updated = await updateTimeOffStatus(userId, id, "approved")
  if (!updated) throw new Error("Solicitud no encontrada.")
  return updated
}

export async function rejectTimeOff(userId: string, id: string): Promise<TimeOff> {
  const updated = await updateTimeOffStatus(userId, id, "rejected")
  if (!updated) throw new Error("Solicitud no encontrada.")
  return updated
}

export async function deleteTimeOff(userId: string, id: string): Promise<void> {
  if (!(await deleteTimeOffRepo(userId, id))) throw new Error("Solicitud no encontrada.")
}

// ---------------------------------------------------------------------------
// Sanctions (sanciones-guardias)
// ---------------------------------------------------------------------------

/**
 * Guardias extended effect: a sanction [start, end] flags a weekend date when
 * the date falls inside [start, addMonths(end, 1)] (same-day-next-month with
 * month-end clamp). Pure — no DB access.
 */
export function isSanctionedForGuardias(start: string, end: string, date: string): boolean {
  if (date < start) return false
  return date <= addMonthsISO(end, 1)
}

/**
 * Assign guard: rejects when `date` falls inside any sanction [start, end]
 * (inclusive) of the given GLOBAL person ids. Batched single JOIN read —
 * no per-person N+1. All-or-nothing: runs before any insert, throws listing
 * names + date. Pre-existing rows are never touched.
 */
export async function assertNoneSanctioned(personIds: string[], date: string): Promise<void> {
  const unique = [...new Set(personIds.filter(Boolean))]
  if (unique.length === 0) return
  const sanctions = await listSanctionsCovering(unique, date)
  if (sanctions.length === 0) return
  const members = await listMembersByPersonIds(unique)
  const memberToPerson = new Map(members.map((member) => [member.id, member.personId]))
  const covered = new Set<string>()
  for (const sanction of sanctions) {
    const personId = memberToPerson.get(sanction.memberId)
    if (personId) covered.add(personId)
  }
  // Defensive fallback: the JOIN guarantees every sanction row belongs to an
  // input person, so an empty `covered` only happens on a concurrent member
  // delete — still block with the sanctioned member names.
  const coveredIds = covered.size > 0 ? [...covered] : unique
  const displayByPerson = new Map<string, string>()
  for (const member of members) {
    if (member.personId && coveredIds.includes(member.personId) && !displayByPerson.has(member.personId)) {
      displayByPerson.set(member.personId, member.name)
    }
  }
  if (displayByPerson.size < coveredIds.length) {
    const missing = coveredIds.filter((id) => !displayByPerson.has(id))
    if (missing.length > 0) {
      const people = await query<{ id: string; display_name: string }>(
        `SELECT id, display_name FROM people WHERE id IN (${missing.map(() => "?").join(",")})`,
        missing,
      )
      for (const row of people) {
        if (!displayByPerson.has(row.id)) displayByPerson.set(row.id, row.display_name)
      }
      for (const id of missing) {
        if (!displayByPerson.has(id)) displayByPerson.set(id, id)
      }
    }
  }
  const names = coveredIds.map((id) => displayByPerson.get(id) ?? id).join(", ")
  throw new Error(
    coveredIds.length === 1
      ? `No se pueden asignar tareas: ${names} está sancionado el ${date}.`
      : `No se pueden asignar tareas: ${names} están sancionados el ${date}.`,
  )
}

/** True when the GLOBAL person has any sanction covering `date` ([start, end]). */
export async function isPersonSanctionedOn(personId: string, date: string): Promise<boolean> {
  if (!personId) return false
  const rows = await listSanctionsCovering([personId], date)
  return rows.length > 0
}

/** Miembro del calendario unificado PM: roster global etiquetado por célula. */
export type UnifiedCalendarMember = StoredMember & { celula: string }

/** Calendario unificado PM: todos los miembros + todas las ausencias. */
export type UnifiedCalendar = {
  members: UnifiedCalendarMember[]
  entries: TimeOff[]
  /**
   * Ids de ausencias que YA deberían estar en `auth_custom.ausencias` y no
   * están. Alimenta el badge "No se cargó en plataforma". Se calcula contra la
   * tabla real, así que se corrige solo.
   */
  unpublished: string[]
}

/**
 * Calendario unificado de TODAS las células (tab "Calendario" de
 * /pm/vacations): para cada supervisor de listSupervisorsForPm(), su roster
 * (getMembers) etiquetado con `sup.celula ?? username`, ordenado por
 * (célula es, nombre); entries = concat de listAllTimeOff(sup.id) por
 * supervisor (ya mergea manual + PeopleForce). Rango: todo — el timeline
 * clippea por semana client-side. Los solapes entre células están
 * permitidos: una persona en N filas emite su licencia en cada fila (fan-out
 * de buildPeopleForceEntries + concat por tenant).
 */
export async function listUnifiedCalendar(): Promise<UnifiedCalendar> {
  const supervisors = await listSupervisorsForPm()
  const members: UnifiedCalendarMember[] = []
  const entries: TimeOff[] = []
  for (const sup of supervisors) {
    const celula = sup.celula ?? sup.username
    const roster = await getMembers(sup.id)
    for (const member of roster) {
      members.push({ ...member, celula })
    }
    entries.push(...(await listAllTimeOff(sup.id)))
  }
  members.sort(
    (a, b) => a.celula.localeCompare(b.celula, "es") || a.name.localeCompare(b.name, "es"),
  )

  // Badge: solo para ausencias que ya tocaba publicar. Las vacaciones lejanas
  // no se marcan (entran por el cron cuando se acerca la fecha).
  const unpublished: string[] = []
  if (isAusenciasSupported()) {
    const today = todayISO()
    const windowEnd = addDays(today, 7)
    const published = new Set(await listPublishedExternalIds(today, windowEnd))
    for (const entry of entries) {
      if (entry.status === "pending") continue
      if (entry.endDate < today) continue
      const isPf = entry.source === "peopleforce"
      if (isPf && entry.startDate > windowEnd) continue
      const externalId = isPf ? entry.id.replace(/^pf-/, "") : entry.id
      if (!published.has(externalId)) unpublished.push(entry.id)
    }
  }

  return { members, entries, unpublished }
}
