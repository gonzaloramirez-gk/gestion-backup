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
  reorderPersonAssignmentForUser,
  unassignTaskForUser,
  updateBankTaskForUser,
  type CreateBankTaskInput,
} from "@/lib/services/daily-tasks"
import { getMemberById, type StoredMember } from "@/lib/db/repos/members-switch"
import type { AssignmentWithDetails } from "@/lib/db/repos/task-assignments-switch"
import type { GroupWithMembers } from "@/lib/db/repos/task-groups-switch"
import { mutate, query, queryOne } from "@/lib/db/query-switch"
import type { PersonRow } from "@/lib/db/schema"
import { addDays, isISODate } from "@/lib/domain/date"
import type { IpRisk } from "@/lib/domain/ip-intel"
import { isShortLeaveType } from "@/lib/domain/timeoff"
import { listOfficialOnDate } from "@/lib/db/repos/peopleforce-switch"
import { listMembersByPersonIds } from "@/lib/db/repos/members-switch"
import { listSanctionsCovering } from "@/lib/db/repos/timeoff-switch"
import { ensurePeopleForceCached } from "@/lib/services/peopleforce"
import { reorderBankTasksCore, type ReorderDirection } from "./reorder-core"
import {
  createGroupCore,
  deleteGroupCore,
  getWeekendRosterCore,
  updateGroupCore,
} from "./task-groups-core"
import type { CreateGroupInput, UpdateGroupPatch } from "@/lib/services/task-groups"
import type { WeekendRoster } from "@/lib/services/weekend-groups-sync"

function revalidate(): void {
  revalidatePath("/daily-tasks")
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** Validate and normalize an email (null clears the link). */
function parseMemberEmail(raw: string | null): string | null {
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

/**
 * Reordena una tarea del banco (↑/↓) para el supervisor actual. El guard de
 * rol vive en reorderBankTasksCore (se rechaza PM server-side, no solo en UI),
 * y la escritura queda acotada al banco visible del supervisor. Tras guardar,
 * se revalidan ambas páginas para que el nuevo orden fluya a /mis-tareas.
 */
export async function reorderBankTasksAction(taskId: string, direction: ReorderDirection): Promise<ActionResult<null>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await reorderBankTasksCore(userId, taskId, direction)
  if (result.ok) {
    revalidatePath("/daily-tasks")
    revalidatePath("/mis-tareas")
  }
  return result
}

export async function assignTasksAction(input: {
  taskIds: string[]
  personIds: string[]
  assignDate: string
  groupId?: string
}): Promise<ActionResult<{ assigned: number; skipped: number }>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(() => assignTasks(userId, input))
  if (result.ok) revalidate()
  return result
}

/**
 * Grupo CRUD — wrappers delgados sobre task-groups-core (guard de rol
 * server-side testeable) + revalidatePath("/daily-tasks") para que las props
 * del server (grupos del selector) se refresquen tras cada cambio.
 */

/** Crea un grupo con nombre + miembros; devuelve el grupo persistido. */
export async function createGroupAction(input: CreateGroupInput): Promise<ActionResult<GroupWithMembers>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await createGroupCore(userId, input)
  if (result.ok) revalidate()
  return result
}

/** Renombra y/o reemplaza miembros de cualquier grupo (edición compartida). */
export async function updateGroupAction(groupId: string, patch: UpdateGroupPatch): Promise<ActionResult<null>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await updateGroupCore(userId, groupId, patch)
  if (result.ok) revalidate()
  return result
}

/**
 * Single-day guardias roster (matched vs unrecognized person ids) for the
 * in-modal group sync. Read-only, so no revalidation is needed — the actual
 * write still goes through `updateGroupAction` when the user presses Guardar.
 */
export async function getWeekendRosterForDateAction(date: string): Promise<ActionResult<WeekendRoster>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  return getWeekendRosterCore(userId, date)
}

/** Borra cualquier grupo (CASCADE a miembros; asignaciones intactas). */
export async function deleteGroupAction(groupId: string): Promise<ActionResult<null>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await deleteGroupCore(userId, groupId)
  if (result.ok) revalidate()
  return result
}

/** Quita una asignación (solo la creó el mismo supervisor). */
export async function unassignTaskAction(assignmentId: string): Promise<ActionResult<null>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(async () => {
    const removed = await unassignTaskForUser(userId, assignmentId)
    if (!removed) throw new Error("La asignación no existe.")
    return null
  })
  if (result.ok) revalidate()
  return result
}

/**
 * Reordena una asignación (↑/↓) dentro del orden de su persona+día. Solo la
 * puede reordenar el supervisor que la creó (el servicio valida assigned_by).
 * Devuelve la lista actualizada para que la UI refresque sin recargar.
 */
export async function reorderPersonAssignmentAction(
  assignmentId: string,
  direction: "up" | "down",
): Promise<ActionResult<AssignmentWithDetails[]>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(() => reorderPersonAssignmentForUser(userId, assignmentId, direction))
  if (result.ok) {
    revalidatePath("/daily-tasks")
    revalidatePath("/mis-tareas")
  }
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

/**
 * Official-leave coverage for ONE date (personId -> PF leave_type), for the
 * assignment picker. Mirrors the server guard (same listOfficialOnDate rule,
 * same day window, same officiality) so the UI disables exactly the people
 * assignTasks would reject. ONE batched query, never per-person. Fail-open:
 * any lookup failure resolves to an empty map (everyone selectable — the
 * server throw in assignTasks still guards the write).
 */
export async function getLeaveByPersonForDateAction(
  assignDate: string,
  personIds: string[],
): Promise<ActionResult<Record<string, string>>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  if (!isISODate(assignDate)) return { ok: false, error: "La fecha de asignación no es válida." }
  try {
    await ensurePeopleForceCached()
    const uniqueIds = [...new Set(personIds.filter(Boolean))].slice(0, 500)
    if (uniqueIds.length === 0) return { ok: true, data: {} }
    const rows = await listOfficialOnDate(uniqueIds, assignDate)
    const map: Record<string, string> = {}
    // Espejo del guard del server (ver assertNoneOnOfficialLeave): las
    // ausencias cortas (turno médico o trámite rápido) no son licencia y no
    // deshabilitan a la persona en el picker.
    for (const row of rows) {
      if (isShortLeaveType(row.leaveType)) continue
      map[row.personId] = row.leaveType
    }
    return { ok: true, data: map }
  } catch {
    return { ok: true, data: {} }
  }
}

/**
 * Sanction coverage for ONE date (personId -> true), for the assignment
 * picker. Mirrors the server guard (same listSanctionsCovering rule, same
 * day window) so the UI disables exactly the people assignTasks would
 * reject. ONE batched query, never per-person. Fail-open: any lookup
 * failure resolves to an empty map (everyone selectable — the server throw
 * in assignTasks still guards the write).
 */
export async function getSanctionByPersonForDateAction(
  assignDate: string,
  personIds: string[],
): Promise<ActionResult<Record<string, true>>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  if (!isISODate(assignDate)) return { ok: false, error: "La fecha de asignación no es válida." }
  try {
    const uniqueIds = [...new Set(personIds.filter(Boolean))].slice(0, 500)
    if (uniqueIds.length === 0) return { ok: true, data: {} }
    const [sanctions, members] = await Promise.all([
      listSanctionsCovering(uniqueIds, assignDate),
      listMembersByPersonIds(uniqueIds),
    ])
    const memberToPerson = new Map<string, string>()
    for (const member of members) {
      if (member.personId) memberToPerson.set(member.id, member.personId)
    }
    const map: Record<string, true> = {}
    for (const sanction of sanctions) {
      const sanctionedPersonId = memberToPerson.get(sanction.memberId)
      if (sanctionedPersonId) map[sanctionedPersonId] = true
    }
    return { ok: true, data: map }
  } catch {
    return { ok: true, data: {} }
  }
}

/**
 * Datos combinados de UNA persona en UNA fecha para el modal del PM:
 * asistencias (marcas por member) + logs de acceso del día (actividad).
 */
export async function getPmUserDayAction(
  date: string,
  personId: string,
): Promise<
  ActionResult<{
    personName: string
    attendance: Array<{ memberId: string; memberName: string; markedAt: string | null }>
    accessLogs: Array<{
      loggedInAt: string
      location: string | null
      ip: string | null
      matched: boolean
      /** Intel de IP del login (migración 108) + ambos proveedores geo (126). */
      ipRisk: IpRisk | null
      ipIsProxy: boolean | null
      ipCountry: string | null
      ipAsn: string | null
      ipOrg: string | null
      ipwhoCountry: string | null
      ipwhoAsn: string | null
      ipwhoOrg: string | null
      ipwhoLocation: string | null
    }>
  }>
> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  return runActionResult(async () => {
    // Members de la persona (para resolver asistencias por member_id).
    const members = await query<{ id: string; name: string }>(
      "SELECT m.id, m.name FROM members m WHERE m.person_id = ?",
      [personId],
    )
    const memberIds = members.map((m) => m.id)
    const attendance = memberIds.length === 0 ? [] : await query<{ member_id: string; marked_at: string | null }>(
      `SELECT member_id, marked_at FROM attendance WHERE date = ? AND member_id IN (${memberIds.map(() => "?").join(",")}) ORDER BY created_at ASC`,
      [date, ...memberIds],
    )
    const person = await queryOne<{ display_name: string | null }>(
      "SELECT display_name FROM people WHERE id = ?",
      [personId],
    )
    // Logs de acceso del día ART (11:00 UTC = 08:00 ART boundary).
    const nextDay = addDays(date, 1)
    const accessLogs = await query<{
      logged_in_at: string
      location: string | null
      ip: string | null
      matched: number
      ip_risk: string | null
      ip_is_proxy: number | null
      ip_country: string | null
      ip_asn: string | null
      ip_org: string | null
      ipwho_country: string | null
      ipwho_asn: string | null
      ipwho_org: string | null
      ipwho_location: string | null
    }>(
      `SELECT logged_in_at, location, ip, matched, ip_risk, ip_is_proxy,
              ip_country, ip_asn, ip_org, ipwho_country, ipwho_asn, ipwho_org, ipwho_location
         FROM login_logs
        WHERE person_id = ? AND logged_in_at >= ? AND logged_in_at < ?
        ORDER BY logged_in_at ASC`,
      [personId, `${date}T11:00:00.000Z`, `${nextDay}T11:00:00.000Z`],
    )
    const memberNameById = new Map(members.map((m) => [m.id, m.name]))
    return {
      personName: person?.display_name ?? personId,
      attendance: attendance.map((a) => ({
        memberId: a.member_id,
        memberName: memberNameById.get(a.member_id) ?? "Miembro",
        markedAt: a.marked_at,
      })),
      accessLogs: accessLogs.map((l) => ({
        loggedInAt: l.logged_in_at,
        location: l.location,
        ip: l.ip,
        matched: l.matched === 1,
        ipRisk: l.ip_risk === "vpn" || l.ip_risk === "suspicious" ? l.ip_risk : null,
        ipIsProxy: l.ip_is_proxy === null ? null : l.ip_is_proxy === 1,
        ipCountry: l.ip_country,
        ipAsn: l.ip_asn,
        ipOrg: l.ip_org,
        ipwhoCountry: l.ipwho_country,
        ipwhoAsn: l.ipwho_asn,
        ipwhoOrg: l.ipwho_org,
        ipwhoLocation: l.ipwho_location,
      })),
    }
  })
}
