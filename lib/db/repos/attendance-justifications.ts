/**
 * Attendance-justification repository — justificaciones de asistencia
 * (migration 109/110). Una fila activa por (member, fecha, kind): `absence`
 * (no ingresó) o `late` (primer ingreso tardío). Motivo/tipo inmutables:
 * anular marca status='voided' y re-justificar inserta fila NUEVA.
 *
 * El lookup va por (member_id, date, kind) —NO por user_id— porque el mismo
 * member puede justificarse desde el panel del supervisor o desde la card del
 * PM (cross-tenant): ambos caminos resuelven al mismo member. `user_id` se
 * persiste para auditoría, igual que `attendance`.
 */
import { randomUUID } from "node:crypto"

import { mutate, query } from "../query"
import type { AttendanceJustificationRow } from "../schema"
import type {
  AttendanceJustification,
  AttendanceJustificationKind,
  AttendanceJustificationType,
} from "@/lib/domain/attendance"

function toJustification(row: AttendanceJustificationRow): AttendanceJustification {
  return {
    id: row.id,
    memberId: row.member_id,
    date: row.date,
    kind: row.kind as AttendanceJustificationKind,
    type: row.justification_type as AttendanceJustificationType | null,
    motive: row.motive,
    authorUserId: row.author_user_id,
    createdAt: row.created_at,
  }
}

/**
 * Justificaciones ACTIVAS de un conjunto de members en una fecha y kind,
 * indexadas por memberId. Un IN por todo el set (sin N+1); vacío → Map vacío.
 */
export async function listActiveJustificationsByMembers(
  memberIds: string[],
  date: string,
  kind: AttendanceJustificationKind = "absence",
): Promise<Map<string, AttendanceJustification>> {
  const result = new Map<string, AttendanceJustification>()
  if (memberIds.length === 0) return result
  const placeholders = memberIds.map(() => "?").join(", ")
  const rows = await query<AttendanceJustificationRow>(
    `SELECT * FROM attendance_justifications
     WHERE member_id IN (${placeholders}) AND date = ? AND kind = ? AND status = 'active'`,
    [...memberIds, date, kind],
  )
  for (const row of rows) {
    // Si hubiera más de una activa (no debería), la primera gana.
    if (!result.has(row.member_id)) result.set(row.member_id, toJustification(row))
  }
  return result
}

/** Justificación activa de un member en una fecha y kind (o undefined). */
export async function getActiveJustification(
  memberId: string,
  date: string,
  kind: AttendanceJustificationKind = "absence",
): Promise<AttendanceJustification | undefined> {
  const rows = await query<AttendanceJustificationRow>(
    `SELECT * FROM attendance_justifications
     WHERE member_id = ? AND date = ? AND kind = ? AND status = 'active'
     ORDER BY created_at DESC LIMIT 1`,
    [memberId, date, kind],
  )
  return rows[0] ? toJustification(rows[0]) : undefined
}

/**
 * Justificaciones activas para un conjunto (members × fechas) y kind, en UNA
 * query. Clave del Map: `${memberId}\u0000${date}`. La usa el dashboard PM,
 * que resuelve varias jornadas de un rango de una sola vez.
 */
export async function listActiveJustificationsByMembersAndDates(
  memberIds: string[],
  dates: string[],
  kind: AttendanceJustificationKind = "absence",
): Promise<Map<string, AttendanceJustification>> {
  const result = new Map<string, AttendanceJustification>()
  if (memberIds.length === 0 || dates.length === 0) return result
  const memberPh = memberIds.map(() => "?").join(", ")
  const datePh = dates.map(() => "?").join(", ")
  const rows = await query<AttendanceJustificationRow>(
    `SELECT * FROM attendance_justifications
     WHERE member_id IN (${memberPh}) AND date IN (${datePh}) AND kind = ? AND status = 'active'`,
    [...memberIds, ...dates, kind],
  )
  for (const row of rows) {
    const key = `${row.member_id}\u0000${row.date}`
    if (!result.has(key)) result.set(key, toJustification(row))
  }
  return result
}

export type NewAttendanceJustification = {
  userId: string
  memberId: string
  date: string
  kind: AttendanceJustificationKind
  /** NULL en el tardío (solo motivo); tipo predefinido en la inasistencia. */
  type: AttendanceJustificationType | null
  motive: string
  authorUserId: string
}

/**
 * Crea una justificación anulando cualquier activa previa del mismo
 * (member, fecha, kind): nunca conviven dos activas. Devuelve la fila nueva.
 */
export async function createAttendanceJustification(
  input: NewAttendanceJustification,
): Promise<AttendanceJustification> {
  await voidAttendanceJustification(input.memberId, input.date, input.kind)
  const id = randomUUID()
  const createdAt = new Date().toISOString()
  await mutate(
    `INSERT INTO attendance_justifications
       (id, user_id, member_id, date, kind, justification_type, motive, author_user_id, status, created_at, voided_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, NULL)`,
    [
      id,
      input.userId,
      input.memberId,
      input.date,
      input.kind,
      input.type,
      input.motive,
      input.authorUserId,
      createdAt,
    ],
  )
  return {
    id,
    memberId: input.memberId,
    date: input.date,
    kind: input.kind,
    type: input.type,
    motive: input.motive,
    authorUserId: input.authorUserId,
    createdAt,
  }
}

/** Anula la justificación activa de un (member, fecha, kind). True si anuló algo. */
export async function voidAttendanceJustification(
  memberId: string,
  date: string,
  kind: AttendanceJustificationKind = "absence",
): Promise<boolean> {
  const changes = await mutate(
    `UPDATE attendance_justifications SET status = 'voided', voided_at = ?
     WHERE member_id = ? AND date = ? AND kind = ? AND status = 'active'`,
    [new Date().toISOString(), memberId, date, kind],
  )
  return changes > 0
}
