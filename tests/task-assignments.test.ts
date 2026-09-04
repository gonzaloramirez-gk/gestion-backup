/**
 * Task assignments — spec 3.x: UNIQUE triple (task, person, date) with
 * ON CONFLICT DO NOTHING, cross-celula visibility (per-person, not
 * per-celula) and "assign to all" producing exactly N rows with frozen
 * link_snapshots.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { assignMany, listByDate, listForPersonOnDate, movePersonAssignment, unassign } from "@/lib/db/repos/task-assignments"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string, celula: string | null = null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
    args: [id, username, "hash", celula, new Date().toISOString()],
  })
}

async function seedPerson(id: string, displayName: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
    args: [id, id, displayName, new Date().toISOString()],
  })
}

async function seedBankTask(id: string, title: string, link: string, createdBy: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO task_bank (id, title, link, scope, created_by, created_at, updated_at) VALUES (?, ?, ?, 'shared', ?, ?, ?)",
    args: [id, title, link, createdBy, new Date().toISOString(), new Date().toISOString()],
  })
}

const DATE = "2026-08-12"
const SNAPSHOT = "https://script.google.com/run?task=1"

describe("task assignments", () => {
  it("skips duplicate (task, person, date) triples — no second row", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedBankTask("task-1", "Llamar 10 clientes", SNAPSHOT, "user-a")

    const first = await assignMany([{ taskId: "task-1", personId: "juan.perez", assignDate: DATE, assignedBy: "user-a", linkSnapshot: SNAPSHOT }])
    const second = await assignMany([{ taskId: "task-1", personId: "juan.perez", assignDate: DATE, assignedBy: "user-a", linkSnapshot: SNAPSHOT }])

    assert.deepEqual(first, { assigned: 1, skipped: 0, byPerson: { "juan.perez": 1 } })
    assert.deepEqual(second, { assigned: 0, skipped: 1, byPerson: {} })
    const rows = await db.execute({ sql: "SELECT COUNT(*) AS n FROM task_assignments WHERE task_id = 'task-1'" })
    assert.equal((rows.rows[0] as unknown as { n: number }).n, 1)
  })

  it("per-person counts: only newly inserted rows count (skipped triples never notify)", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedPerson("maria.gomez", "Maria Gomez")
    await seedBankTask("task-1", "Tarea 1", SNAPSHOT, "user-a")
    await seedBankTask("task-2", "Tarea 2", SNAPSHOT, "user-a")
    // juan already has task-1 from a previous action; maria has nothing.
    await assignMany([{ taskId: "task-1", personId: "juan.perez", assignDate: DATE, assignedBy: "user-a", linkSnapshot: SNAPSHOT }])

    const result = await assignMany([
      { taskId: "task-1", personId: "juan.perez", assignDate: DATE, assignedBy: "user-a", linkSnapshot: SNAPSHOT },
      { taskId: "task-2", personId: "juan.perez", assignDate: DATE, assignedBy: "user-a", linkSnapshot: SNAPSHOT },
      { taskId: "task-1", personId: "maria.gomez", assignDate: DATE, assignedBy: "user-a", linkSnapshot: SNAPSHOT },
    ])

    assert.deepEqual(result, { assigned: 2, skipped: 1, byPerson: { "juan.perez": 1, "maria.gomez": 1 } })
  })

  it("assigns the same person a different task the same day", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedBankTask("task-1", "Tarea 1", SNAPSHOT, "user-a")
    await seedBankTask("task-2", "Tarea 2", SNAPSHOT, "user-a")

    const result = await assignMany([
      { taskId: "task-1", personId: "juan.perez", assignDate: DATE, assignedBy: "user-a", linkSnapshot: SNAPSHOT },
      { taskId: "task-2", personId: "juan.perez", assignDate: DATE, assignedBy: "user-a", linkSnapshot: SNAPSHOT },
    ])

    assert.deepEqual(result, { assigned: 2, skipped: 0, byPerson: { "juan.perez": 2 } })
  })

  it("assign-to-all with N people creates exactly N rows, each with its own snapshot", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedPerson("maria.gomez", "Maria Gomez")
    await seedPerson("carlos.diaz", "Carlos Diaz")
    await seedBankTask("task-1", "Tarea común", SNAPSHOT, "user-a")

    const people = ["juan.perez", "maria.gomez", "carlos.diaz"]
    const result = await assignMany(
      people.map((personId) => ({ taskId: "task-1", personId, assignDate: DATE, assignedBy: "user-a", linkSnapshot: SNAPSHOT })),
    )

    assert.deepEqual(result, {
      assigned: 3,
      skipped: 0,
      byPerson: { "juan.perez": 1, "maria.gomez": 1, "carlos.diaz": 1 },
    })
    const rows = await db.execute({ sql: "SELECT COUNT(*) AS n FROM task_assignments WHERE task_id = 'task-1' AND assign_date = ?", args: [DATE] })
    assert.equal((rows.rows[0] as unknown as { n: number }).n, 3)
  })

  it("freezes link_snapshot at assign time — later bank edits do not rewrite it", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedBankTask("task-1", "Tarea", SNAPSHOT, "user-a")

    await assignMany([{ taskId: "task-1", personId: "juan.perez", assignDate: DATE, assignedBy: "user-a", linkSnapshot: SNAPSHOT }])
    await db.execute({ sql: "UPDATE task_bank SET link = ? WHERE id = 'task-1'", args: ["https://script.google.com/run?task=CHANGED"] })

    const [assignment] = await listForPersonOnDate("juan.perez", DATE)
    assert.equal(assignment.linkSnapshot, SNAPSHOT)
    assert.equal(assignment.taskLink, "https://script.google.com/run?task=CHANGED")
  })

  it("lists per person regardless of celula (visibility is per-person)", async () => {
    await seedUser("user-a", "alice", "M6")
    await seedUser("user-b", "bob", "Shipping")
    await seedPerson("juan.perez", "Juan Perez")
    await seedBankTask("task-1", "Tarea de otra célula", SNAPSHOT, "user-b")

    await assignMany([{ taskId: "task-1", personId: "juan.perez", assignDate: DATE, assignedBy: "user-b", linkSnapshot: SNAPSHOT }])

    const mine = await listForPersonOnDate("juan.perez", DATE)
    assert.equal(mine.length, 1)
    assert.equal(mine[0].taskTitle, "Tarea de otra célula")
    assert.equal(mine[0].personName, "juan.perez")
  })

  it("listByDate exposes bank + person details for the supervisor summary", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedBankTask("task-1", "Llamar 10 clientes", SNAPSHOT, "user-a")
    await assignMany([{ taskId: "task-1", personId: "juan.perez", assignDate: DATE, assignedBy: "user-a", linkSnapshot: SNAPSHOT }])

    const rows = await listByDate(DATE)

    assert.equal(rows.length, 1)
    assert.equal(rows[0].taskTitle, "Llamar 10 clientes")
    assert.equal(rows[0].personDisplayName, "Juan Perez")
    assert.equal(rows[0].linkSnapshot, SNAPSHOT)
  })

  it("listByDate exposes the assigning user's username (assignedByUsername)", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedBankTask("task-1", "Llamar 10 clientes", SNAPSHOT, "user-a")
    await assignMany([{ taskId: "task-1", personId: "juan.perez", assignDate: DATE, assignedBy: "user-a", linkSnapshot: SNAPSHOT }])

    const rows = await listByDate(DATE)
    assert.equal(rows[0].assignedByUsername, "alice")
  })

  it("listByDate returns null assignedByUsername when assigned_by points to a missing user", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedBankTask("task-1", "Llamar 10 clientes", SNAPSHOT, "user-a")
    // assigned_by is NOT NULL + FK; disable the FK to simulate a dangling
    // reference and prove the LEFT JOIN yields null (badge then omitted).
    await db.execute("PRAGMA foreign_keys = OFF")
    await db.execute({
      sql: "INSERT INTO task_assignments (id, task_id, person_id, assign_date, assigned_by, link_snapshot, position, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)",
      args: ["a-orphan", "task-1", "juan.perez", DATE, "ghost-user", SNAPSHOT, new Date().toISOString()],
    })

    const rows = await listByDate(DATE)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].assignedByUsername, null)
  })

  it("unassign removes the assignment AND its open events", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedBankTask("task-1", "Llamar 10 clientes", SNAPSHOT, "user-a")
    const [assignment] = await assignManyWithIds([{ taskId: "task-1", personId: "juan.perez", assignDate: DATE, assignedBy: "user-a", linkSnapshot: SNAPSHOT }])
    await db.execute({
      sql: "INSERT INTO task_open_events (id, assignment_id, opened_at) VALUES (?, ?, ?)",
      args: ["evt-1", assignment, new Date().toISOString()],
    })

    const removed = await unassign(assignment)

    assert.equal(removed, true)
    assert.equal((await listByDate(DATE)).length, 0)
    const events = await db.execute("SELECT COUNT(*) n FROM task_open_events WHERE assignment_id = ?", [assignment])
    assert.equal(Number((events.rows[0] as unknown as { n: number }).n), 0)
  })

  it("unassign returns false for an unknown id", async () => {
    assert.equal(await unassign("no-existe"), false)
  })

  it("assigning 2+ tasks to the same person the same day yields increasing positions (new task at the end)", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedBankTask("task-1", "Tarea 1", SNAPSHOT, "user-a")
    await seedBankTask("task-2", "Tarea 2", SNAPSHOT, "user-a")
    await seedBankTask("task-3", "Tarea 3", SNAPSHOT, "user-a")

    await assignMany([
      { taskId: "task-1", personId: "juan.perez", assignDate: DATE, assignedBy: "user-a", linkSnapshot: SNAPSHOT },
      { taskId: "task-2", personId: "juan.perez", assignDate: DATE, assignedBy: "user-a", linkSnapshot: SNAPSHOT },
      { taskId: "task-3", personId: "juan.perez", assignDate: DATE, assignedBy: "user-a", linkSnapshot: SNAPSHOT },
    ])

    const rows = await listForPersonOnDate("juan.perez", DATE)
    assert.equal(rows.length, 3)
    // Assign order = position order: task-1 first, task-3 last.
    assert.deepEqual(rows.map((r) => r.taskTitle), ["Tarea 1", "Tarea 2", "Tarea 3"])
    assert.deepEqual(rows.map((r) => r.position), [1, 2, 3])
  })

  it("listForPersonOnDate returns tasks ordered by position", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedBankTask("task-1", "Tarea 1", SNAPSHOT, "user-a")
    await seedBankTask("task-2", "Tarea 2", SNAPSHOT, "user-a")
    await seedBankTask("task-3", "Tarea 3", SNAPSHOT, "user-a")

    const ids = await assignManyWithIds([
      { taskId: "task-1", personId: "juan.perez", assignDate: DATE, assignedBy: "user-a", linkSnapshot: SNAPSHOT },
      { taskId: "task-2", personId: "juan.perez", assignDate: DATE, assignedBy: "user-a", linkSnapshot: SNAPSHOT },
      { taskId: "task-3", personId: "juan.perez", assignDate: DATE, assignedBy: "user-a", linkSnapshot: SNAPSHOT },
    ])

    // Manually set a deliberate position order independent of assign order.
    await db.execute({ sql: "UPDATE task_assignments SET position = ? WHERE id = ?", args: [1, ids[2]] })
    await db.execute({ sql: "UPDATE task_assignments SET position = ? WHERE id = ?", args: [2, ids[0]] })
    await db.execute({ sql: "UPDATE task_assignments SET position = ? WHERE id = ?", args: [3, ids[1]] })

    const rows = await listForPersonOnDate("juan.perez", DATE)
    assert.deepEqual(rows.map((r) => r.taskTitle), ["Tarea 3", "Tarea 1", "Tarea 2"])
  })

  it("movePersonAssignment moves a task down and persists the new order", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedBankTask("task-1", "Tarea 1", SNAPSHOT, "user-a")
    await seedBankTask("task-2", "Tarea 2", SNAPSHOT, "user-a")
    await seedBankTask("task-3", "Tarea 3", SNAPSHOT, "user-a")

    await assignMany([
      { taskId: "task-1", personId: "juan.perez", assignDate: DATE, assignedBy: "user-a", linkSnapshot: SNAPSHOT },
      { taskId: "task-2", personId: "juan.perez", assignDate: DATE, assignedBy: "user-a", linkSnapshot: SNAPSHOT },
      { taskId: "task-3", personId: "juan.perez", assignDate: DATE, assignedBy: "user-a", linkSnapshot: SNAPSHOT },
    ])

    const before = await listForPersonOnDate("juan.perez", DATE)
    assert.deepEqual(before.map((r) => r.taskTitle), ["Tarea 1", "Tarea 2", "Tarea 3"])

    // Move task-1 down → [Tarea 2, Tarea 1, Tarea 3]
    const down = await movePersonAssignment("juan.perez", DATE, before[0].id, "down")
    assert.deepEqual(down.map((r) => r.taskTitle), ["Tarea 2", "Tarea 1", "Tarea 3"])

    // Move task-3 up → [Tarea 2, Tarea 3, Tarea 1]
    const up = await movePersonAssignment("juan.perez", DATE, down[2].id, "up")
    assert.deepEqual(up.map((r) => r.taskTitle), ["Tarea 2", "Tarea 3", "Tarea 1"])

    // Persisted: a fresh read matches the reordered list, with dense positions.
    const persisted = await listForPersonOnDate("juan.perez", DATE)
    assert.deepEqual(persisted.map((r) => r.taskTitle), ["Tarea 2", "Tarea 3", "Tarea 1"])
    assert.deepEqual(persisted.map((r) => r.position), [1, 2, 3])
  })

  it("movePersonAssignment does nothing for a single task or an out-of-range move", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedBankTask("task-1", "Tarea 1", SNAPSHOT, "user-a")
    await seedBankTask("task-2", "Tarea 2", SNAPSHOT, "user-a")
    await seedBankTask("task-3", "Tarea 3", SNAPSHOT, "user-a")

    const [single] = await assignManyWithIds([{ taskId: "task-1", personId: "juan.perez", assignDate: DATE, assignedBy: "user-a", linkSnapshot: SNAPSHOT }])
    const singleMove = await movePersonAssignment("juan.perez", DATE, single, "down")
    assert.deepEqual(singleMove.map((r) => r.taskTitle), ["Tarea 1"])

    await assignManyWithIds([
      { taskId: "task-2", personId: "juan.perez", assignDate: DATE, assignedBy: "user-a", linkSnapshot: SNAPSHOT },
      { taskId: "task-3", personId: "juan.perez", assignDate: DATE, assignedBy: "user-a", linkSnapshot: SNAPSHOT },
    ])
    // First already at top: moving up is a no-op; last already at bottom: down is a no-op.
    const [first, , last] = await listForPersonOnDate("juan.perez", DATE)
    const noUp = await movePersonAssignment("juan.perez", DATE, first.id, "up")
    const noDown = await movePersonAssignment("juan.perez", DATE, last.id, "down")
    assert.deepEqual(noUp.map((r) => r.taskTitle), ["Tarea 1", "Tarea 2", "Tarea 3"])
    assert.deepEqual(noDown.map((r) => r.taskTitle), ["Tarea 1", "Tarea 2", "Tarea 3"])
  })
})

/** assignMany + return the created assignment ids (test helper). */
async function assignManyWithIds(inputs: Parameters<typeof assignMany>[0]): Promise<string[]> {
  const rows: string[] = []
  for (const input of inputs) {
    const inserted = await db.execute({
      sql: "INSERT INTO task_assignments (id, task_id, person_id, assign_date, assigned_by, link_snapshot, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      args: [`id-${Math.random().toString(36).slice(2)}`, input.taskId, input.personId, input.assignDate, input.assignedBy, input.linkSnapshot, new Date().toISOString()],
    })
    if (inserted.rowsAffected > 0) {
      const row = await db.execute("SELECT id FROM task_assignments WHERE task_id = ? AND person_id = ? AND assign_date = ?", [input.taskId, input.personId, input.assignDate])
      rows.push((row.rows[0] as unknown as { id: string }).id)
    }
  }
  return rows
}
