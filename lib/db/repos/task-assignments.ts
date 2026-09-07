/**
 * Task assignments repository — per-person, per-day task links.
 *
 * The UNIQUE (task_id, person_id, assign_date) constraint plus
 * `ON CONFLICT DO NOTHING` make assignment idempotent: re-assigning the
 * same triple never duplicates. `link_snapshot` is copied from the bank at
 * assign time (service layer), so later bank edits never rewrite history.
 */
import { randomUUID } from "node:crypto"

import { mutate, query } from "../query"

export type AssignmentInput = {
  taskId: string
  personId: string
  assignDate: string
  assignedBy: string
  linkSnapshot: string
}

export type Assignment = {
  id: string
  taskId: string
  personId: string
  assignDate: string
  assignedBy: string
  linkSnapshot: string
  position: number
  createdAt: string
}

/** Assignment joined with bank + person data for supervisor views. */
export type AssignmentWithDetails = Assignment & {
  taskTitle: string
  taskLink: string
  taskDescription: string | null
  taskScope: string
  personName: string
  personDisplayName: string
  /** Username of the supervisor who assigned the task (null if user was deleted / assigned_by is null). */
  assignedByUsername: string | null
}

export type AssignManyResult = {
  assigned: number
  skipped: number
  /** personId -> rows actually inserted for that person in this call (0 never appears). */
  byPerson: Record<string, number>
}

/**
 * Insert many assignments, skipping any (task, person, date) triple that
 * already exists. Returns how many rows were created and how many skipped,
 * plus the per-person count of NEW assignments (for side effects like the
 * Slack notification — a skipped triple must never notify).
 */
export async function assignMany(inputs: AssignmentInput[]): Promise<AssignManyResult> {
  let assigned = 0
  let skipped = 0
  const byPerson: Record<string, number> = {}
  for (const input of inputs) {
    const id = randomUUID()
    const changes = await mutate(
      `INSERT INTO task_assignments (id, task_id, person_id, assign_date, assigned_by, link_snapshot, position, created_at)
       VALUES (?, ?, ?, ?, ?, ?,
               (SELECT COALESCE(MAX(position), 0) + 1 FROM task_assignments WHERE person_id = ? AND assign_date = ?),
               ?)
       ON CONFLICT (task_id, person_id, assign_date) DO NOTHING`,
      [id, input.taskId, input.personId, input.assignDate, input.assignedBy, input.linkSnapshot, input.personId, input.assignDate, new Date().toISOString()],
    )
    if (changes > 0) {
      assigned += 1
      byPerson[input.personId] = (byPerson[input.personId] ?? 0) + 1
    } else {
      skipped += 1
    }
  }
  return { assigned, skipped, byPerson }
}

/** Assignment with bank + person + assigner details for the PM activity view. */
export type AssignmentActivityRow = AssignmentWithDetails & {
  /** Célula del supervisor que asignó (null si el usuario se borró). */
  assignedByCelula: string | null
}

/**
 * Asignaciones de un rango [desde, hasta] con banco + persona + asignante
 * (para la vista "Actividad supervisores" del PM). Ordenadas por fecha,
 * hora de creación y título — el service agrupa por día/supervisor.
 */
export async function listByRange(desde: string, hasta: string): Promise<AssignmentActivityRow[]> {
  return query<AssignmentActivityRow>(
    `SELECT a.id,
            a.task_id AS taskId,
            a.person_id AS personId,
            a.assign_date AS assignDate,
            a.assigned_by AS assignedBy,
            a.link_snapshot AS linkSnapshot,
            a.position AS position,
            a.created_at AS createdAt,
            b.title AS taskTitle,
            b.link AS taskLink,
            b.description AS taskDescription,
            b.scope AS taskScope,
            p.display_name AS personDisplayName,
            p.canonical_name AS personName,
            u.username AS assignedByUsername,
            au.celula AS assignedByCelula
     FROM task_assignments a
     JOIN task_bank b ON b.id = a.task_id
     JOIN people p ON p.id = a.person_id
     LEFT JOIN users u ON u.id = a.assigned_by
     LEFT JOIN users au ON au.id = a.assigned_by
      WHERE a.assign_date >= ? AND a.assign_date <= ?
      ORDER BY a.assign_date ASC, a.created_at ASC, b.title COLLATE NOCASE`,
    [desde, hasta],
  )
}

/** Every assignment for a date, with bank + person details (supervisor summary). */
export async function listByDate(assignDate: string): Promise<AssignmentWithDetails[]> {
  const rows = await query<AssignmentWithDetails>(
    `SELECT a.id,
            a.task_id AS taskId,
            a.person_id AS personId,
            a.assign_date AS assignDate,
            a.assigned_by AS assignedBy,
            a.link_snapshot AS linkSnapshot,
            a.position AS position,
            a.created_at AS createdAt,
            b.title AS taskTitle,
            b.link AS taskLink,
            b.description AS taskDescription,
            b.scope AS taskScope,
            p.display_name AS personDisplayName,
            p.canonical_name AS personName,
            u.username AS assignedByUsername
     FROM task_assignments a
     JOIN task_bank b ON b.id = a.task_id
     JOIN people p ON p.id = a.person_id
     LEFT JOIN users u ON u.id = a.assigned_by
      WHERE a.assign_date = ?
      ORDER BY p.display_name COLLATE NOCASE, a.position ASC, b.title COLLATE NOCASE`,
    [assignDate],
  )
  return rows
}

/**
 * Quita una asignación (task, person, date). Devuelve false si no existía.
 * Los eventos de apertura asociados se borran en cascada (FK con ON DELETE
 * CASCADE — ver 029? no: el evento usa FK simple, así que se borran antes).
 */
export async function unassign(assignmentId: string): Promise<boolean> {
  // Los open events referencian la asignación por FK simple: borrarlos
  // primero para no chocar con el constraint.
  await mutate("DELETE FROM task_open_events WHERE assignment_id = ?", [assignmentId])
  const changes = await mutate("DELETE FROM task_assignments WHERE id = ?", [assignmentId])
  return changes > 0
}

/** Today's (or any day's) assignments for one person — the user view. */
export async function listForPersonOnDate(personId: string, assignDate: string): Promise<AssignmentWithDetails[]> {
  const rows = await query<AssignmentWithDetails>(
    `SELECT a.id,
            a.task_id AS taskId,
            a.person_id AS personId,
            a.assign_date AS assignDate,
            a.assigned_by AS assignedBy,
            a.link_snapshot AS linkSnapshot,
            a.position AS position,
            a.created_at AS createdAt,
            b.title AS taskTitle,
            b.link AS taskLink,
            b.description AS taskDescription,
            b.scope AS taskScope,
            p.display_name AS personDisplayName,
            p.canonical_name AS personName
     FROM task_assignments a
     JOIN task_bank b ON b.id = a.task_id
     JOIN people p ON p.id = a.person_id
      WHERE a.person_id = ? AND a.assign_date = ?
      ORDER BY a.position ASC, a.created_at ASC, b.title COLLATE NOCASE`,
    [personId, assignDate],
  )
  return rows
}

/**
 * Reorder one assignment within a person+date's task order (per-person, not
 * global). Dense-ifies legacy rows (position 0) to 1..N, then swaps the
 * target assignment one slot up/down and re-reads the list. Returns the
 * updated, ordered list so the UI can refresh deterministically.
 */
export async function movePersonAssignment(
  personId: string,
  assignDate: string,
  assignmentId: string,
  direction: "up" | "down",
): Promise<AssignmentWithDetails[]> {
  const current = await listForPersonOnDate(personId, assignDate)
  if (current.length < 2) return current

  // Dense-ify: reassign positions 1..N in the current order, so legacy rows
  // with position 0 don't break the swap or produce duplicate positions.
  await Promise.all(current.map((row, i) => mutate("UPDATE task_assignments SET position = ? WHERE id = ?", [i + 1, row.id])))

  const index = current.findIndex((row) => row.id === assignmentId)
  if (index === -1) return current

  let swapWith = -1
  if (direction === "up" && index > 0) swapWith = index - 1
  else if (direction === "down" && index < current.length - 1) swapWith = index + 1
  if (swapWith === -1) return current

  const target = current[index]
  const neighbor = current[swapWith]
  // Target takes the neighbor's slot; neighbor takes the target's.
  await mutate("UPDATE task_assignments SET position = ? WHERE id = ?", [swapWith + 1, target.id])
  await mutate("UPDATE task_assignments SET position = ? WHERE id = ?", [index + 1, neighbor.id])

  return listForPersonOnDate(personId, assignDate)
}
