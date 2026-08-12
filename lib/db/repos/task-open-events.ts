/**
 * Task open events repository — the only tracking signal. Passive by
 * design: every card click appends one event; there are no status buttons.
 * "First open" is derived as the earliest event per assignment.
 */
import { randomUUID } from "node:crypto"

import { mutate, query, queryOne } from "../query"

export type OpenEventInput = {
  assignmentId: string
  openedAt: string
  ip: string | null
  userAgent: string | null
}

export type OpenEvent = {
  id: string
  assignmentId: string
  openedAt: string
  ip: string | null
  userAgent: string | null
}

/** Append an open event. Called once per click — no deduplication. */
export async function recordOpen(input: OpenEventInput): Promise<OpenEvent> {
  const id = randomUUID()
  await mutate(
    `INSERT INTO task_open_events (id, assignment_id, opened_at, ip, user_agent)
     VALUES (?, ?, ?, ?, ?)`,
    [id, input.assignmentId, input.openedAt, input.ip, input.userAgent],
  )
  return { id, ...input }
}

/** Earliest open timestamp for an assignment (null = never opened). */
export async function firstOpen(assignmentId: string): Promise<string | null> {
  const row = await queryOne<{ opened_at: string }>(
    "SELECT MIN(opened_at) AS opened_at FROM task_open_events WHERE assignment_id = ?",
    [assignmentId],
  )
  return row?.opened_at ?? null
}

/** Total opens for an assignment (a double click records two events). */
export async function openCount(assignmentId: string): Promise<number> {
  const row = await queryOne<{ n: number }>(
    "SELECT COUNT(*) AS n FROM task_open_events WHERE assignment_id = ?",
    [assignmentId],
  )
  return Number(row?.n ?? 0)
}

export type AssignmentTracking = {
  assignmentId: string
  firstOpenedAt: string | null
  opens: number
}

/** First-open + open count for every assignment of a date (supervisor summary). */
export async function summaryForDate(assignDate: string): Promise<AssignmentTracking[]> {
  const rows = await query<AssignmentTracking>(
    `SELECT a.id AS assignmentId,
            MIN(e.opened_at) AS firstOpenedAt,
            COUNT(e.id) AS opens
     FROM task_assignments a
     LEFT JOIN task_open_events e ON e.assignment_id = a.id
     WHERE a.assign_date = ?
     GROUP BY a.id`,
    [assignDate],
  )
  return rows.map((row) => ({
    assignmentId: row.assignmentId,
    firstOpenedAt: row.firstOpenedAt,
    opens: Number(row.opens),
  }))
}
