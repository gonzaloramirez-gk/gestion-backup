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
import type { TaskAssignmentRow } from "../schema"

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
}

function toAssignment(row: TaskAssignmentRow): Assignment {
  return {
    id: row.id,
    taskId: row.task_id,
    personId: row.person_id,
    assignDate: row.assign_date,
    assignedBy: row.assigned_by,
    linkSnapshot: row.link_snapshot,
    createdAt: row.created_at,
  }
}

/**
 * Insert many assignments, skipping any (task, person, date) triple that
 * already exists. Returns how many rows were created and how many skipped.
 */
export async function assignMany(inputs: AssignmentInput[]): Promise<{ assigned: number; skipped: number }> {
  let assigned = 0
  let skipped = 0
  for (const input of inputs) {
    const id = randomUUID()
    const changes = await mutate(
      `INSERT INTO task_assignments (id, task_id, person_id, assign_date, assigned_by, link_snapshot, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (task_id, person_id, assign_date) DO NOTHING`,
      [id, input.taskId, input.personId, input.assignDate, input.assignedBy, input.linkSnapshot, new Date().toISOString()],
    )
    if (changes > 0) assigned += 1
    else skipped += 1
  }
  return { assigned, skipped }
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
     WHERE a.assign_date = ?
     ORDER BY p.display_name COLLATE NOCASE, b.title COLLATE NOCASE`,
    [assignDate],
  )
  return rows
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
     ORDER BY b.title COLLATE NOCASE`,
    [personId, assignDate],
  )
  return rows
}
