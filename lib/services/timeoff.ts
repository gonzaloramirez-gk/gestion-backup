/** Time-off use cases per tenant. */
import { cache } from "react"

import type { TimeOff, TimeOffType } from "@/lib/domain"
import {
  deleteTimeOff as deleteTimeOffRepo,
  insertTimeOff,
  listTimeOffByMember,
  updateTimeOffStatus,
} from "@/lib/db/repos/timeoff-switch"
import { listMembers } from "@/lib/db/repos/members-switch"
import type { StoredMember } from "@/lib/db/repos/members-switch"
import { listSupervisorsForPm } from "@/lib/db/repos/users-switch"
import { getMembers } from "@/lib/services/members"
import { buildPeopleForceEntries } from "@/lib/services/peopleforce"

const memoByMember = cache((userId: string, memberId: string) => listTimeOffByMember(userId, memberId))

export type CreateTimeOffInput = { memberId: string; startDate: string; endDate: string; type: TimeOffType; note?: string }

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
  return insertTimeOff(userId, { memberId: input.memberId, startDate: input.startDate, endDate: input.endDate, type: input.type, note: input.note })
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

/** Miembro del calendario unificado PM: roster global etiquetado por célula. */
export type UnifiedCalendarMember = StoredMember & { celula: string }

/** Calendario unificado PM: todos los miembros + todas las ausencias. */
export type UnifiedCalendar = {
  members: UnifiedCalendarMember[]
  entries: TimeOff[]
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
  return { members, entries }
}
