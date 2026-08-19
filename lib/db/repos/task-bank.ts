/**
 * Task bank repository — scoped CRUD for daily tasks.
 *
 * Scope rules (D10): repos take the acting `userId` and enforce
 * visibility/editability in SQL: `shared` tasks belong to every supervisor,
 * `private` tasks only to their creator. Invariants above the repo (service
 * layer) mirror this, but the SQL guard is the last line of defense.
 */
import { randomUUID } from "node:crypto"

import { mutate, query, queryOne } from "../query"
import type { TaskBankRow, TaskBankScope } from "../schema"

export type NewBankTask = {
  title: string
  link: string
  description?: string
  scope: TaskBankScope
}

export type BankTask = {
  id: string
  title: string
  link: string
  description: string | null
  scope: TaskBankScope
  position: number
  createdBy: string
  createdAt: string
  updatedAt: string
}

function toBankTask(row: TaskBankRow): BankTask {
  return {
    id: row.id,
    title: row.title,
    link: row.link,
    description: row.description,
    scope: row.scope,
    position: row.position,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

const VISIBLE_WHERE = `(scope = 'shared' OR created_by = ?)`

/** Every task the supervisor can see: shared + their own private ones. */
export async function listVisibleBankTasks(userId: string): Promise<BankTask[]> {
  const rows = await query<TaskBankRow>(
    `SELECT * FROM task_bank
     WHERE ${VISIBLE_WHERE}
     ORDER BY position ASC, created_at DESC, id ASC`,
    [userId],
  )
  return rows.map(toBankTask)
}

export type MoveDirection = "up" | "down"

/**
 * Swap the target task's `position` with its immediate neighbor in the
 * acting supervisor's *visible* bank (scoped via VISIBLE_WHERE, identical to
 * listVisibleBankTasks). A move at either end is a no-op. Legacy rows that
 * share `position = 0` are densified to 1..N once (the first move that hits a
 * tie), after which every move is a pure two-value swap.
 */
export async function moveBankTask(userId: string, taskId: string, direction: MoveDirection): Promise<void> {
  const ordered = await query<TaskBankRow>(
    `SELECT * FROM task_bank
     WHERE ${VISIBLE_WHERE}
     ORDER BY position ASC, created_at DESC, id ASC`,
    [userId],
  )
  const index = ordered.findIndex((r) => r.id === taskId)
  if (index === -1) return
  const neighborIndex = direction === "up" ? index - 1 : index + 1
  if (neighborIndex < 0 || neighborIndex >= ordered.length) return

  const target = ordered[index]
  const neighbor = ordered[neighborIndex]

  // Densify the visible bank on a tie (legacy 0 rows) so later swaps stay tight.
  let positions = ordered.map((r) => r.position)
  if (target.position === neighbor.position) {
    positions = ordered.map((_, i) => i + 1)
    for (let i = 0; i < ordered.length; i++) {
      await mutate("UPDATE task_bank SET position = ?, updated_at = ? WHERE id = ?", [
        positions[i],
        new Date().toISOString(),
        ordered[i].id,
      ])
    }
  }

  const targetPos = positions[index]
  const neighborPos = positions[neighborIndex]
  await mutate("UPDATE task_bank SET position = ?, updated_at = ? WHERE id = ?", [
    neighborPos,
    new Date().toISOString(),
    target.id,
  ])
  await mutate("UPDATE task_bank SET position = ?, updated_at = ? WHERE id = ?", [
    targetPos,
    new Date().toISOString(),
    neighbor.id,
  ])
}

/** Scoped single-task read — undefined for tasks the user cannot see. */
export async function getVisibleBankTask(userId: string, id: string): Promise<BankTask | undefined> {
  const row = await queryOne<TaskBankRow>(
    `SELECT * FROM task_bank
     WHERE id = ? AND ${VISIBLE_WHERE}`,
    [id, userId],
  )
  return row ? toBankTask(row) : undefined
}

export async function createBankTask(userId: string, input: NewBankTask): Promise<BankTask> {
  const id = randomUUID()
  const now = new Date().toISOString()
  await mutate(
    `INSERT INTO task_bank (id, title, link, description, scope, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, input.title.trim(), input.link.trim(), input.description?.trim() || null, input.scope, userId, now, now],
  )
  const row = await queryOne<TaskBankRow>("SELECT * FROM task_bank WHERE id = ?", [id])
  if (!row) throw new Error(`Bank task ${id} could not be read after insert.`)
  return toBankTask(row)
}

export type UpdateBankTaskInput = {
  title?: string
  link?: string
  description?: string | null
  scope?: TaskBankScope
}

/**
 * Scoped update. Returns undefined when the task does not exist or the
 * acting user cannot edit it (private task of another supervisor).
 */
export async function updateBankTask(userId: string, id: string, patch: UpdateBankTaskInput): Promise<BankTask | undefined> {
  const entries: Array<{ column: string; value: string | null }> = []
  if (patch.title !== undefined) entries.push({ column: "title", value: patch.title.trim() })
  if (patch.link !== undefined) entries.push({ column: "link", value: patch.link.trim() })
  if (patch.description !== undefined) entries.push({ column: "description", value: patch.description?.trim() || null })
  if (patch.scope !== undefined) entries.push({ column: "scope", value: patch.scope })
  if (entries.length === 0) return getVisibleBankTask(userId, id)
  entries.push({ column: "updated_at", value: new Date().toISOString() })
  const setClause = entries.map(({ column }) => `${column} = ?`).join(", ")
  const changes = await mutate(
    `UPDATE task_bank SET ${setClause} WHERE id = ? AND ${VISIBLE_WHERE}`,
    [...entries.map((e) => e.value), id, userId],
  )
  if (changes === 0) return undefined
  const row = await queryOne<TaskBankRow>("SELECT * FROM task_bank WHERE id = ?", [id])
  return row ? toBankTask(row) : undefined
}

/**
 * Scoped delete, cascading assignments + their open events so no orphan
 * rows keep surfacing in supervisor summaries. Returns false when the task
 * is not visible to the acting user.
 */
export async function deleteBankTask(userId: string, id: string): Promise<boolean> {
  // Children first: task_assignments references task_bank and
  // task_open_events references task_assignments (FKs are immediate).
  const visible = await getVisibleBankTask(userId, id)
  if (!visible) return false
  await mutate(
    `DELETE FROM task_open_events WHERE assignment_id IN (SELECT id FROM task_assignments WHERE task_id = ?)`,
    [id],
  )
  await mutate("DELETE FROM task_assignments WHERE task_id = ?", [id])
  const changes = await mutate(`DELETE FROM task_bank WHERE id = ? AND ${VISIBLE_WHERE}`, [id, userId])
  return changes > 0
}
