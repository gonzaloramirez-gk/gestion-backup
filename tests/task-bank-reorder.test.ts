/**
 * Reordering the daily-task bank (orden-tareas-diarias) — REQ-1, REQ-2, REQ-6.
 *
 * moveBankTask swaps a task's `position` with its neighbor in the acting
 * supervisor's *visible* bank. Moves at the ends are no-ops; legacy `0`
 * rows are densified to 1..N on the first tie, then pure swaps. Private
 * banks of two supervisors stay isolated (VISIBLE_WHERE scope).
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { createBankTask, listVisibleBankTasks, moveBankTask } from "@/lib/db/repos/task-bank"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string, role: "supervisor" | "pm" = "supervisor"): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, ?, NULL, ?)",
    args: [id, username, "hash", role, new Date().toISOString()],
  })
}

/** Insert a bank task with an explicit position + monotic created_at (t0 + n seconds). */
async function seedBankTask(
  id: string,
  title: string,
  createdBy: string,
  position: number,
  order: number,
  scope: "shared" | "private" = "shared",
): Promise<void> {
  const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, order)).toISOString()
  await db.execute({
    sql: "INSERT INTO task_bank (id, title, link, scope, created_by, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    args: [id, title, "https://script.google.com/1", scope, createdBy, position, createdAt, createdAt],
  })
}

/** Titles in the order listVisibleBankTasks returns (position ASC, ...). */
async function titlesFor(userId: string): Promise<string[]> {
  return (await listVisibleBankTasks(userId)).map((t) => t.title)
}

describe("moveBankTask — swap reorder", () => {
  it("moves a middle task up by swapping with its neighbor", async () => {
    await seedUser("user-a", "alice")
    await seedBankTask("A", "A", "user-a", 1, 1)
    await seedBankTask("B", "B", "user-a", 2, 2)
    await seedBankTask("C", "C", "user-a", 3, 3)

    await moveBankTask("user-a", "B", "up")

    assert.deepEqual(await titlesFor("user-a"), ["B", "A", "C"])
  })

  it("moving the first task up is a no-op", async () => {
    await seedUser("user-a", "alice")
    await seedBankTask("A", "A", "user-a", 1, 1)
    await seedBankTask("B", "B", "user-a", 2, 2)
    await seedBankTask("C", "C", "user-a", 3, 3)

    await moveBankTask("user-a", "A", "up")

    assert.deepEqual(await titlesFor("user-a"), ["A", "B", "C"])
  })

  it("moving the last task down is a no-op", async () => {
    await seedUser("user-a", "alice")
    await seedBankTask("A", "A", "user-a", 1, 1)
    await seedBankTask("B", "B", "user-a", 2, 2)
    await seedBankTask("C", "C", "user-a", 3, 3)

    await moveBankTask("user-a", "C", "down")

    assert.deepEqual(await titlesFor("user-a"), ["A", "B", "C"])
  })

  it("moving a single task is a harmless no-op", async () => {
    await seedUser("user-a", "alice")
    await seedBankTask("A", "A", "user-a", 1, 1)

    await moveBankTask("user-a", "A", "up")
    await moveBankTask("user-a", "A", "down")

    assert.deepEqual(await titlesFor("user-a"), ["A"])
  })

  it("densifies legacy all-zero positions on first tie, then swaps", async () => {
    await seedUser("user-a", "alice")
    // All position 0; explicit created_at (DESC) makes the visible order [A, B, C]
    // because A gets the latest timestamp.
    await seedBankTask("A", "A", "user-a", 0, 3)
    await seedBankTask("B", "B", "user-a", 0, 2)
    await seedBankTask("C", "C", "user-a", 0, 1)

    await moveBankTask("user-a", "A", "down")

    // A swapped down past B → [B, A, C] with dense positions 1,2,3.
    assert.deepEqual(await titlesFor("user-a"), ["B", "A", "C"])
    const rows = await db.execute({
      sql: "SELECT id, position FROM task_bank WHERE created_by = 'user-a' ORDER BY position ASC, created_at DESC, id ASC",
    })
    const byId = new Map((rows.rows as unknown as Array<{ id: string; position: number }>).map((r) => [r.id, r.position]))
    assert.equal(byId.get("B"), 1)
    assert.equal(byId.get("A"), 2)
    assert.equal(byId.get("C"), 3)
  })

  it("keeps two supervisors' private banks isolated", async () => {
    await seedUser("user-a", "alice")
    await seedUser("user-b", "bob")
    await seedBankTask("A1", "A1", "user-a", 1, 1, "private")
    await seedBankTask("A2", "A2", "user-a", 2, 2, "private")
    await seedBankTask("B1", "B1", "user-b", 1, 1, "private")
    await seedBankTask("B2", "B2", "user-b", 2, 2, "private")

    // A moves its first private task down.
    await moveBankTask("user-a", "A1", "down")

    assert.deepEqual(await titlesFor("user-a"), ["A2", "A1"])
    // B's private bank is untouched.
    assert.deepEqual(await titlesFor("user-b"), ["B1", "B2"])
  })

  it("a task the user cannot see is ignored (no-op, no error)", async () => {
    await seedUser("user-a", "alice")
    await seedUser("user-b", "bob")
    const priv = await createBankTask("user-a", { title: "Privada", link: "https://x", scope: "private" })

    // user-b calls move on user-a's private task → not in b's visible bank.
    await moveBankTask("user-b", priv.id, "up")

    const visibleForB = await listVisibleBankTasks("user-b")
    assert.equal(visibleForB.find((t) => t.id === priv.id), undefined)
  })
})
