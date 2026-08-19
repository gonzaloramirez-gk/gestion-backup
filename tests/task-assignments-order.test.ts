/**
 * Ordering the user view by per-assignment position (orden de tareas por
 * persona) — the supervisor reorders each person's tasks independently, and
 * listForPersonOnDate returns them in that per-assignment order.
 *
 * Falls back to created_at (then title) when positions tie (or are 0 for
 * legacy rows).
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

async function seedBankTask(id: string, title: string, createdBy: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO task_bank (id, title, link, scope, created_by, created_at, updated_at) VALUES (?, ?, ?, 'shared', ?, ?, ?)",
    args: [id, title, "https://script.google.com/1", createdBy, new Date().toISOString(), new Date().toISOString()],
  })
}

const DATE = "2026-08-12"

async function assign(taskId: string, personId: string, by: string, position: number, createdAt = new Date().toISOString()): Promise<void> {
  await db.execute({
    sql: "INSERT INTO task_assignments (id, task_id, person_id, assign_date, assigned_by, link_snapshot, position, created_at) VALUES (?, ?, ?, ?, ?, 'https://script.google.com/1', ?, ?)",
    args: [`asg-${taskId}-${personId}`, taskId, personId, DATE, by, position, createdAt],
  })
}

describe("listForPersonOnDate — per-assignment position ordering", () => {
  it("returns assignments in per-assignment position order", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedBankTask("pos3", "C Tarea", "user-a")
    await seedBankTask("pos1", "A Tarea", "user-a")
    await seedBankTask("pos2", "B Tarea", "user-a")
    // Assign in a non-sorted order; per-assignment positions drive the output.
    await assign("pos3", "juan.perez", "user-a", 3)
    await assign("pos1", "juan.perez", "user-a", 1)
    await assign("pos2", "juan.perez", "user-a", 2)

    const rows = await listForPersonOnDate("juan.perez", DATE)

    assert.deepEqual(
      rows.map((r) => r.taskTitle),
      ["A Tarea", "B Tarea", "C Tarea"],
    )
  })

  it("falls back to created_at (then title) on a position tie", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedBankTask("t-banana", "Banana", "user-a")
    await seedBankTask("t-apple", "Apple", "user-a")
    // Both position 0 (legacy rows); created_at decides the order.
    await assign("t-banana", "juan.perez", "user-a", 0, "2026-08-12T10:00:00.000Z")
    await assign("t-apple", "juan.perez", "user-a", 0, "2026-08-12T09:00:00.000Z")

    const rows = await listForPersonOnDate("juan.perez", DATE)

    assert.deepEqual(
      rows.map((r) => r.taskTitle),
      ["Apple", "Banana"],
    )
  })
})
