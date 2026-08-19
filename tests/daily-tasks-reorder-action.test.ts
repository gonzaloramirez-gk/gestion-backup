/**
 * Server-side role guard for bank reordering (orden-tareas-diarias) — REQ-4.
 *
 * reorderBankTasksCore is the guard the "use server" action runs: a PM (or
 * any non-supervisor) is rejected before any position write, and no
 * task_bank.position changes. A supervisor reorders and persists.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { createBankTask, listVisibleBankTasks } from "@/lib/db/repos/task-bank"
import { reorderBankTasksCore } from "@/lib/actions/reorder-core"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string, role: "supervisor" | "pm"): Promise<void> {
  // NB: username must NOT be "admin"/"gonza" — those collide with the
  // default PM/supervisor seeded during init() (unique username constraint).
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, ?, NULL, ?)",
    args: [id, username, "hash", role, new Date().toISOString()],
  })
}

async function positionOf(taskId: string): Promise<number> {
  const rows = await db.execute({ sql: "SELECT position FROM task_bank WHERE id = ?", args: [taskId] })
  return (rows.rows[0] as unknown as { position: number }).position
}

describe("reorderBankTasksCore — supervisor-only guard", () => {
  it("rejects a PM and changes no position", async () => {
    await seedUser("user-sup", "alice", "supervisor")
    await seedUser("user-pm", "pmcarlos", "pm")
    const task = await createBankTask("user-sup", { title: "T", link: "https://x", scope: "shared" })
    await db.execute({ sql: "UPDATE task_bank SET position = 5 WHERE id = ?", args: [task.id] })

    const result = await reorderBankTasksCore("user-pm", task.id, "up")

    assert.equal(result.ok, false)
    assert.equal(await positionOf(task.id), 5)
  })

  it("rejects an unauthenticated/unknown user", async () => {
    await seedUser("user-sup", "alice", "supervisor")
    const task = await createBankTask("user-sup", { title: "T", link: "https://x", scope: "shared" })

    const result = await reorderBankTasksCore("ghost-user", task.id, "up")

    assert.equal(result.ok, false)
  })

  it("lets a supervisor reorder and persists the swap", async () => {
    await seedUser("user-sup", "alice", "supervisor")
    const a = await createBankTask("user-sup", { title: "A", link: "https://x", scope: "shared" })
    const b = await createBankTask("user-sup", { title: "B", link: "https://x", scope: "shared" })

    const result = await reorderBankTasksCore("user-sup", a.id, "down")

    assert.equal(result.ok, true)
    const order = await listVisibleBankTasks("user-sup")
    assert.deepEqual(
      order.map((t) => t.id),
      [b.id, a.id],
    )
  })
})
