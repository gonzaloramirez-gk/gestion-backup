/**
 * Ordering the user view by task_bank.position (orden-tareas-diarias) — REQ-3.
 *
 * listForPersonOnDate must return assignments in b.position order, falling
 * back to alphabetical by title when positions tie (or are 0).
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { listForPersonOnDate } from "@/lib/db/repos/task-assignments"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', NULL, ?)",
    args: [id, username, "hash", new Date().toISOString()],
  })
}

async function seedPerson(id: string, displayName: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
    args: [id, id, displayName, new Date().toISOString()],
  })
}

async function seedBankTask(id: string, title: string, createdBy: string, position: number): Promise<void> {
  await db.execute({
    sql: "INSERT INTO task_bank (id, title, link, scope, created_by, position, created_at, updated_at) VALUES (?, ?, ?, 'shared', ?, ?, ?, ?)",
    args: [id, title, "https://script.google.com/1", createdBy, position, new Date().toISOString(), new Date().toISOString()],
  })
}

const DATE = "2026-08-12"

async function assign(taskId: string, personId: string, by: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO task_assignments (id, task_id, person_id, assign_date, assigned_by, link_snapshot, created_at) VALUES (?, ?, ?, ?, ?, 'https://script.google.com/1', ?)",
    args: [`asg-${taskId}-${personId}`, taskId, personId, DATE, by, new Date().toISOString()],
  })
}

describe("listForPersonOnDate — position ordering", () => {
  it("returns assignments in task_bank.position order", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedBankTask("pos3", "C Tarea", "user-a", 3)
    await seedBankTask("pos1", "A Tarea", "user-a", 1)
    await seedBankTask("pos2", "B Tarea", "user-a", 2)
    await assign("pos3", "juan.perez", "user-a")
    await assign("pos1", "juan.perez", "user-a")
    await assign("pos2", "juan.perez", "user-a")

    const rows = await listForPersonOnDate("juan.perez", DATE)

    assert.deepEqual(
      rows.map((r) => r.taskTitle),
      ["A Tarea", "B Tarea", "C Tarea"],
    )
  })

  it("falls back to alphabetical by title on a position tie", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedBankTask("t-banana", "Banana", "user-a", 0)
    await seedBankTask("t-apple", "Apple", "user-a", 0)
    await assign("t-banana", "juan.perez", "user-a")
    await assign("t-apple", "juan.perez", "user-a")

    const rows = await listForPersonOnDate("juan.perez", DATE)

    assert.deepEqual(
      rows.map((r) => r.taskTitle),
      ["Apple", "Banana"],
    )
  })
})
