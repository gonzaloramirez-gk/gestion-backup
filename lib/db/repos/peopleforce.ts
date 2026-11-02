/**
 * PeopleForce repository (migrations 058/059) — espejo person-scoped de
 * licencias oficiales. Upsert por PF id (externo, sin AUTOINCREMENT), lectura
 * por rango, meta del sync (day-marker), filas unmatched (reporte PM-only) y
 * cleanup de ventana −7d/+60d. `listOfficialOnDate` alimenta el bloque de
 * assignTasks y los badges de licencia.
 */
import { mutate, query, queryOne } from "../query"
import type { PeopleForceLeaveRow, PeopleForceUnmatchedRow } from "../schema"

export type PeopleForceLeaveInput = {
  id: string
  personId: string
  memberId: string
  leaveType: string
  startsOn: string
  endsOn: string
  halfDay: "morning" | "afternoon" | null
  employeeEmail: string
  /** Nombre del empleado del payload PF (migration 059). */
  employeeName: string
  /** Comentario del payload PF, tal cual (migration 059). */
  comment: string
  /** Array COMPLETO [{id, fullName, state}] — sin filtrar (migration 059). */
  approvals: Array<{ id: number; fullName: string; state: string }>
  /** Array [{filename, url, expires_at}] del payload real (migration 059). */
  attachments: Array<{ filename: string; url: string; expires_at: string }>
  createdAt: string
  updatedAt: string
}

/** Upsert batch por PF id — idempotente (ON CONFLICT DO UPDATE). */
export async function upsertPeopleForceLeaves(rows: PeopleForceLeaveInput[]): Promise<void> {
  for (const row of rows) {
    await mutate(
      `INSERT INTO peopleforce_leaves
         (id, person_id, member_id, leave_type, starts_on, ends_on, half_day, official, employee_email, employee_name, comment, approvals_json, attachments_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         person_id = excluded.person_id,
         member_id = excluded.member_id,
         leave_type = excluded.leave_type,
         starts_on = excluded.starts_on,
         ends_on = excluded.ends_on,
         half_day = excluded.half_day,
         official = 1,
         employee_email = excluded.employee_email,
         employee_name = excluded.employee_name,
         comment = excluded.comment,
         approvals_json = excluded.approvals_json,
         attachments_json = excluded.attachments_json,
         updated_at = excluded.updated_at`,
      [row.id, row.personId, row.memberId, row.leaveType, row.startsOn, row.endsOn, row.halfDay, row.employeeEmail, row.employeeName, row.comment, JSON.stringify(row.approvals), JSON.stringify(row.attachments), row.createdAt, row.updatedAt],
    )
  }
}

/** Licencias que solapan [from, to] inclusive (todas las personas). */
export async function getPeopleForceLeavesByRange(from: string, to: string): Promise<PeopleForceLeaveRow[]> {
  return query<PeopleForceLeaveRow>(
    "SELECT * FROM peopleforce_leaves WHERE starts_on <= ? AND ends_on >= ? ORDER BY starts_on ASC",
    [to, from],
  )
}

/** Valor de una clave de meta del sync (ej. last_sync ART), o undefined. */
export async function getPeopleForceMeta(key: string): Promise<string | undefined> {
  const rows = await query<{ value: string }>("SELECT value FROM peopleforce_sync_meta WHERE key = ?", [key])
  return rows[0]?.value
}

export async function setPeopleForceMeta(key: string, value: string): Promise<void> {
  await mutate(
    "INSERT INTO peopleforce_sync_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    [key, value],
  )
}

/** Filas unmatched (empleados PF sin persona/member) — reporte PM-only. */
export async function listPeopleForceUnmatched(): Promise<PeopleForceUnmatchedRow[]> {
  return query<PeopleForceUnmatchedRow>("SELECT * FROM peopleforce_unmatched ORDER BY created_at ASC")
}

/** Upsert de una fila unmatched (idempotente por PF id). */
export async function upsertPeopleForceUnmatched(input: {
  id: string
  employeeName: string
  email: string
  leaveType: string
  startsOn: string
  endsOn: string
  createdAt: string
}): Promise<void> {
  await mutate(
    `INSERT INTO peopleforce_unmatched (id, employee_name, email, leave_type, starts_on, ends_on, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       employee_name = excluded.employee_name,
       email = excluded.email,
       leave_type = excluded.leave_type,
       starts_on = excluded.starts_on,
       ends_on = excluded.ends_on`,
    [input.id, input.employeeName, input.email, input.leaveType, input.startsOn, input.endsOn, input.createdAt],
  )
}

/** Borra filas que quedaron FUERA de la ventana [from, to]; devuelve cuántas. */
export async function deletePeopleForceLeavesOutsideWindow(from: string, to: string): Promise<number> {
  return mutate("DELETE FROM peopleforce_leaves WHERE ends_on < ? OR starts_on > ?", [from, to])
}

/**
 * Borra filas DENTRO de la ventana cuyos id NO están en `keepIds` — un leave
 * que deja de ser oficial (ej. se retira) desaparece del espejo en el próximo
 * sync en vez de quedar stale. Si keepIds está vacío, borra toda la ventana.
 */
export async function deletePeopleForceLeavesExceptNotIn(
  keepIds: string[],
  from: string,
  to: string,
): Promise<number> {
  if (keepIds.length === 0) {
    return mutate("DELETE FROM peopleforce_leaves WHERE starts_on <= ? AND ends_on >= ?", [to, from])
  }
  const placeholders = keepIds.map(() => "?").join(",")
  return mutate(
    `DELETE FROM peopleforce_leaves
     WHERE starts_on <= ? AND ends_on >= ? AND id NOT IN (${placeholders})`,
    [to, from, ...keepIds],
  )
}

/** Borra la fila unmatched de un leave que AHORA sí matcheó. */
export async function deletePeopleForceUnmatched(id: string): Promise<number> {
  return mutate("DELETE FROM peopleforce_unmatched WHERE id = ?", [id])
}

export type OfficialOnDateRow = {
  personId: string
  /** people.display_name (fallback person_id). */
  name: string
  leaveType: string
  halfDay: "morning" | "afternoon" | null
}

/**
 * Licencias oficiales de personas dadas que cubren `date` (inclusive). Es la
 * consulta del bloque de assignTasks (REQ-6) y de los badges (REQ-7).
 *
 * Las desactivadas manualmente (peopleforce_leave_cancellations, migration
 * 107) se excluyen acá: no bloquean tareas ni prenden badges.
 */
export async function listOfficialOnDate(personIds: string[], date: string): Promise<OfficialOnDateRow[]> {
  if (personIds.length === 0) return []
  const placeholders = personIds.map(() => "?").join(",")
  return query<OfficialOnDateRow>(
    `SELECT l.person_id AS personId,
            COALESCE(p.display_name, l.person_id) AS name,
            l.leave_type AS leaveType,
            l.half_day AS halfDay
     FROM peopleforce_leaves l
     LEFT JOIN people p ON p.id = l.person_id
     WHERE l.official = 1
       AND l.person_id IN (${placeholders})
       AND l.starts_on <= ? AND l.ends_on >= ?
       AND l.id NOT IN (SELECT pf_id FROM peopleforce_leave_cancellations)
     ORDER BY l.starts_on ASC`,
    [...personIds, date, date],
  )
}

/** Una licencia del espejo por PF id, o undefined. */
export async function getPeopleForceLeaveById(id: string): Promise<PeopleForceLeaveRow | undefined> {
  return queryOne<PeopleForceLeaveRow>("SELECT * FROM peopleforce_leaves WHERE id = ?", [id])
}

/** PF ids con la validación desactivada manualmente (migration 107). */
export async function listCancelledPfLeaveIds(): Promise<string[]> {
  const rows = await query<{ pf_id: string }>("SELECT pf_id FROM peopleforce_leave_cancellations")
  return rows.map((row) => row.pf_id)
}

/**
 * Desactiva la validación de una licencia (idempotente): el espejo sigue
 * intacto para que el sync no la reactive, pero deja de bloquear y se muestra
 * marcada como desactivada.
 */
export async function cancelPeopleForceLeave(input: {
  pfId: string
  cancelledBy?: string | null
  reason?: string | null
}): Promise<void> {
  await mutate(
    `INSERT INTO peopleforce_leave_cancellations (pf_id, cancelled_by, cancelled_at, reason)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (pf_id) DO UPDATE SET cancelled_by = excluded.cancelled_by, cancelled_at = excluded.cancelled_at, reason = excluded.reason`,
    [input.pfId, input.cancelledBy ?? null, new Date().toISOString(), input.reason ?? null],
  )
}

/** Reactiva la validación de una licencia (borra la desactivación). */
export async function reactivatePeopleForceLeave(pfId: string): Promise<void> {
  await mutate("DELETE FROM peopleforce_leave_cancellations WHERE pf_id = ?", [pfId])
}