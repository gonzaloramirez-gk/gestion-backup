/**
 * Task bank — spec 2.x: ownership scopes. Private tasks are invisible and
 * immutable for other supervisors; shared tasks are editable by anyone.
 * (Broken-link detection is tested with the daily-tasks service in WU3.)
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import {
  createBankTask,
  deleteBankTask,
  getVisibleBankTask,
  listVisibleBankTasks,
  updateBankTask,
} from "@/lib/db/repos/task-bank"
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

describe("task bank scopes", () => {
  it("lists shared + own private tasks for a supervisor", async () => {
    await seedUser("user-a", "alice")
    const shared = await createBankTask("user-a", { title: "Común", link: "https://script.google.com/1", scope: "shared" })
    const own = await createBankTask("user-a", { title: "Propia", link: "https://script.google.com/2", scope: "private" })

    const visible = await listVisibleBankTasks("user-a")

    assert.deepEqual(visible.map((t) => t.id).sort(), [own.id, shared.id].sort())
    assert.equal(visible.find((t) => t.id === shared.id)?.scope, "shared")
  })

  it("hides private tasks of another supervisor", async () => {
    await seedUser("user-a", "alice")
    await seedUser("user-b", "bob")
    const privateTask = await createBankTask("user-a", { title: "Solo de A", link: "https://script.google.com/1", scope: "private" })
    const sharedTask = await createBankTask("user-a", { title: "Común", link: "https://script.google.com/2", scope: "shared" })

    const visibleForB = await listVisibleBankTasks("user-b")

    assert.deepEqual(visibleForB.map((t) => t.id), [sharedTask.id])
    assert.equal(await getVisibleBankTask("user-b", privateTask.id), undefined)
  })

  it("rejects edits and deletes of another supervisor's private task", async () => {
    await seedUser("user-a", "alice")
    await seedUser("user-b", "bob")
    const privateTask = await createBankTask("user-a", { title: "Solo de A", link: "https://script.google.com/1", scope: "private" })

    const edited = await updateBankTask("user-b", privateTask.id, { title: "Hackeado" })
    assert.equal(edited, undefined)
    assert.equal(await deleteBankTask("user-b", privateTask.id), false)
    // La tarea sigue intacta para su dueña.
    assert.equal((await getVisibleBankTask("user-a", privateTask.id))?.title, "Solo de A")
  })

  it("lets any supervisor edit a shared task — the change applies for all", async () => {
    await seedUser("user-a", "alice")
    await seedUser("user-b", "bob")
    const shared = await createBankTask("user-a", { title: "Común", link: "https://script.google.com/1", scope: "shared" })

    const updated = await updateBankTask("user-b", shared.id, { title: "Editada por B", link: "https://script.google.com/2" })

    assert.equal(updated?.title, "Editada por B")
    assert.equal(updated?.link, "https://script.google.com/2")
    assert.equal((await getVisibleBankTask("user-a", shared.id))?.title, "Editada por B")
  })

  it("deletes a task and cascades its assignments + open events", async () => {
    await seedUser("user-a", "alice")
    const task = await createBankTask("user-a", { title: "T", link: "https://script.google.com/1", scope: "shared" })
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES ('juan.perez', 'juan.perez', 'Juan Perez', ?)",
      args: [new Date().toISOString()],
    })
    await db.execute({
      sql: "INSERT INTO task_assignments (id, task_id, person_id, assign_date, assigned_by, link_snapshot, created_at) VALUES ('asg-1', ?, 'juan.perez', '2026-08-12', 'user-a', ?, ?)",
      args: [task.id, task.link, new Date().toISOString()],
    })
    await db.execute({
      sql: "INSERT INTO task_open_events (id, assignment_id, opened_at) VALUES ('evt-1', 'asg-1', ?)",
      args: [new Date().toISOString()],
    })

    assert.equal(await deleteBankTask("user-a", task.id), true)

    const assignments = await db.execute({ sql: "SELECT COUNT(*) AS n FROM task_assignments WHERE task_id = ?", args: [task.id] })
    assert.equal((assignments.rows[0] as unknown as { n: number }).n, 0)
    const events = await db.execute({ sql: "SELECT COUNT(*) AS n FROM task_open_events WHERE assignment_id = 'asg-1'" })
    assert.equal((events.rows[0] as unknown as { n: number }).n, 0)
  })
})
