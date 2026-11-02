/**
 * Attendance use cases per tenant.
 */
import { cache } from "react"

import type {
  Attendance,
  AttendanceJustification,
  AttendanceJustificationKind,
  AttendanceJustificationType,
  Member,
} from "@/lib/domain"
import { listAttendanceByDate, listAttendanceByMember, markAttendance, unmarkAttendance } from "@/lib/db/repos/attendance-switch"
import {
  createAttendanceJustification,
  getActiveJustification,
  listActiveJustificationsByMembers,
  voidAttendanceJustification,
} from "@/lib/db/repos/attendance-justifications-switch"
import { listMembersByPersonIds } from "@/lib/db/repos/members-switch"
import {
  excludeEmployeeLateDayForJustification,
  restoreEmployeeLateDayForJustification,
} from "@/lib/db/repos/employee-late-warnings-switch"
import { query, queryOne } from "@/lib/db/query-switch"
import { todayISO, toArgTime } from "@/lib/domain/date"

const memoByDate = cache((userId: string, date: string) => listAttendanceByDate(userId, date))

export type AttendanceLogEntry = { member: Member; attendance: Attendance }

export async function getPresentToday(userId: string, members: Member[]): Promise<Member[]> {
  const records = await memoByDate(userId, todayISO())
  const presentIds = new Set(records.map((r) => r.memberId))
  return members.filter((m) => presentIds.has(m.id))
}

export async function getAttendanceLog(userId: string, memberId: string): Promise<Attendance[]> {
  return listAttendanceByMember(userId, memberId)
}

export async function getAttendanceByDate(userId: string, date: string): Promise<Attendance[]> {
  return memoByDate(userId, date)
}

export async function mark(userId: string, memberId: string): Promise<void> {
  await markAttendance(userId, memberId, todayISO(), toArgTime(new Date()))
}

export async function unmark(userId: string, memberId: string): Promise<void> {
  await unmarkAttendance(userId, memberId, todayISO())
}

// ---------------------------------------------------------------------------
// Justificaciones de asistencia (migration 109/110): inasistencia + tardío
// ---------------------------------------------------------------------------

/** Justificaciones activas de hoy para un set de members (indexadas por id). */
export async function getJustifiedToday(
  memberIds: string[],
  kind: AttendanceJustificationKind = "absence",
): Promise<Map<string, AttendanceJustification>> {
  return listActiveJustificationsByMembers(memberIds, todayISO(), kind)
}

/** Justifica la inasistencia de hoy de un member del supervisor. */
export async function justifyAbsence(
  userId: string,
  memberId: string,
  type: AttendanceJustificationType,
  motive: string,
): Promise<AttendanceJustification> {
  return createAttendanceJustification({
    userId,
    memberId,
    date: todayISO(),
    kind: "absence",
    type,
    motive: motive.trim(),
    authorUserId: userId,
  })
}

/** Anula la justificación de inasistencia de hoy de un member. */
export async function unjustifyAbsence(memberId: string): Promise<boolean> {
  return voidAttendanceJustification(memberId, todayISO(), "absence")
}

/** Justifica el ingreso tardío de hoy de un member del supervisor (solo motivo). */
export async function justifyLate(userId: string, memberId: string, motive: string): Promise<AttendanceJustification> {
  const date = todayISO()
  const justification = await createAttendanceJustification({
    userId,
    memberId,
    date,
    kind: "late",
    type: null,
    motive: motive.trim(),
    authorUserId: userId,
  })
  // Sacar el día del registro histórico del empleado (no suma para las 3
  // tardanzas semanales): el member puede tener persona global o no.
  await excludeEmployeeDayForMember(memberId, date)
  return justification
}

/** Anula la justificación de ingreso tardío de hoy de un member. */
export async function unjustifyLate(memberId: string): Promise<boolean> {
  const date = todayISO()
  const voided = await voidAttendanceJustification(memberId, date, "late")
  await restoreEmployeeDayForMember(memberId, date)
  return voided
}

/** Resuelve la persona global de un member y excluye su día del registro. */
async function excludeEmployeeDayForMember(memberId: string, date: string): Promise<void> {
  const row = await queryOne<{ person_id: string | null }>("SELECT person_id FROM members WHERE id = ?", [memberId])
  if (row?.person_id) await excludeEmployeeLateDayForJustification(row.person_id, date)
}

/** Resuelve la persona global de un member y restaura su día en el registro. */
async function restoreEmployeeDayForMember(memberId: string, date: string): Promise<void> {
  const row = await queryOne<{ person_id: string | null }>("SELECT person_id FROM members WHERE id = ?", [memberId])
  if (row?.person_id) await restoreEmployeeLateDayForJustification(row.person_id, date)
}

/**
 * Asistencia de una PERSONA en una fecha arbitraria: marca presencia en TODOS
 * sus members activos (una persona puede estar en varias células). Espejo
 * datado de `markAttendanceForPerson` — lo usa el PM desde su card de ausentes.
 * Idempotente: `markAttendance` conserva la primera marca del día.
 */
export async function markAttendanceForPersonOnDate(
  personId: string,
  date: string,
): Promise<{ membersMarked: number }> {
  const rows = await query<{ user_id: string; id: string }>(
    "SELECT user_id, id FROM members WHERE person_id = ? AND status = 'active'",
    [personId],
  )
  const markedAt = toArgTime(new Date())
  for (const row of rows) {
    await markAttendance(row.user_id, row.id, date, markedAt)
  }
  return { membersMarked: rows.length }
}

/** Justificación activa de una PERSONA (cualquiera de sus members) en una fecha. */
export async function getPersonJustificationOnDate(
  personId: string,
  date: string,
  kind: AttendanceJustificationKind = "absence",
): Promise<AttendanceJustification | undefined> {
  const members = await listMembersByPersonIds([personId])
  for (const member of members) {
    const justification = await getActiveJustification(member.id, date, kind)
    if (justification) return justification
  }
  return undefined
}

/**
 * Justifica a una PERSONA en una fecha: escribe una fila por cada member del
 * roster global de esa persona (cross-tenant, lo usa el PM). `kind` distingue
 * inasistencia de ingreso tardío.
 */
export async function justifyPersonOnDate(
  personId: string,
  date: string,
  kind: AttendanceJustificationKind,
  type: AttendanceJustificationType | null,
  motive: string,
  authorUserId: string,
): Promise<{ membersJustified: number }> {
  const members = await listMembersByPersonIds([personId])
  const cleanMotive = motive.trim()
  for (const member of members) {
    await createAttendanceJustification({
      userId: member.userId,
      memberId: member.id,
      date,
      kind,
      type,
      motive: cleanMotive,
      authorUserId,
    })
  }
  // El tardío justificado no suma al registro histórico del empleado.
  if (kind === "late") await excludeEmployeeLateDayForJustification(personId, date)
  return { membersJustified: members.length }
}

/** Anula la justificación de una PERSONA en una fecha para el `kind` dado. */
export async function unjustifyPersonOnDate(
  personId: string,
  date: string,
  kind: AttendanceJustificationKind,
): Promise<{ membersUnjustified: number }> {
  const members = await listMembersByPersonIds([personId])
  let count = 0
  for (const member of members) {
    if (await voidAttendanceJustification(member.id, date, kind)) count += 1
  }
  if (kind === "late") await restoreEmployeeLateDayForJustification(personId, date)
  return { membersUnjustified: count }
}

/**
 * Auto-attendance on person login: every member row linked to this person
 * gets a presence mark for today (the person may belong to several celulas
 * / supervisors). Idempotent — markAttendance upserts. This is what turns
 * the supervisor panel green without any manual click.
 */
export async function markAttendanceForPerson(personId: string): Promise<{ membersMarked: number }> {
  const rows = await query<{ user_id: string; id: string }>(
    "SELECT user_id, id FROM members WHERE person_id = ? AND status = 'active'",
    [personId],
  )
  const date = todayISO()
  const markedAt = toArgTime(new Date())
  for (const row of rows) {
    await markAttendance(row.user_id, row.id, date, markedAt)
  }
  return { membersMarked: rows.length }
}
