/**
 * Tracking summary — spec 4.2: derived plain-language status (first open,
 * open count, "N sin abrir de M"), and snapshot-vs-bank ⚠ detection.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { assignTasks, buildSummary } from "@/lib/services/daily-tasks"
import { recordOpen } from "@/lib/db/repos/task-open-events"
import { createBankTaskForUser } from "@/lib/services/daily-tasks"
import { updateBankTask } from "@/lib/db/repos/task-bank"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string, celula: string | null = "M6"): Promise<void> {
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

const DATE = "2026-08-12"
// Malformed on purpose: link health resolves without touching the network.
const LINK = "not-a-real-url"

describe("buildSummary (plain-language tracking)", () => {
  it("derives first-open (earliest) and total opens from the events", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    const task = await createBankTaskForUser("user-a", { title: "Llamar 10 clientes", link: LINK, scope: "shared" })

    const { assigned } = await assignTasks("user-a", { taskIds: [task.id], personIds: ["juan.perez"], assignDate: DATE })
    assert.equal(assigned, 1)
    const assignmentResult = await db.execute({
      sql: "SELECT id FROM task_assignments WHERE task_id = ? AND assign_date = ?",
      args: [task.id, DATE],
    })
    const assignmentId = (assignmentResult.rows[0] as unknown as { id: string }).id

    await recordOpen({ assignmentId, openedAt: "2026-08-12T15:30:00.000Z", ip: null, userAgent: null })
    await recordOpen({ assignmentId, openedAt: "2026-08-12T14:10:00.000Z", ip: null, userAgent: null })

    const summary = await buildSummary(DATE)
    const row = summary.assignments[0]
    assert.equal(row.firstOpenedAt, "2026-08-12T14:10:00.000Z") // earliest, not latest
    assert.equal(row.opens, 2)
    assert.equal(summary.opened, 1)
    assert.equal(summary.unopened, 0)
  })

  it("aggregates 'N sin abrir de M' across people", async () => {
    await seedUser("user-a", "alice")
    for (const [id, name] of [
      ["juan.perez", "Juan Perez"],
      ["maria.gomez", "Maria Gomez"],
      ["carlos.diaz", "Carlos Diaz"],
    ] as const) {
      await seedPerson(id, name)
    }
    const task = await createBankTaskForUser("user-a", { title: "Tarea común", link: LINK, scope: "shared" })
    await assignTasks("user-a", {
      taskIds: [task.id],
      personIds: ["juan.perez", "maria.gomez", "carlos.diaz"],
      assignDate: DATE,
    })

    const [row] = (
      await db.execute({ sql: "SELECT id FROM task_assignments WHERE task_id = ? ORDER BY person_id LIMIT 1", args: [task.id] })
    ).rows as unknown as [{ id: string }]
    await recordOpen({ assignmentId: row.id, openedAt: "2026-08-12T14:00:00.000Z", ip: null, userAgent: null })

    const summary = await buildSummary(DATE)

    assert.equal(summary.total, 3)
    assert.equal(summary.opened, 1)
    assert.equal(summary.unopened, 2)
    const unopened = summary.assignments.filter((a) => a.firstOpenedAt === null)
    assert.equal(unopened.length, 2)
  })

  it("flags ⚠ when the bank link changed after assignment — snapshot stays frozen", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    const task = await createBankTaskForUser("user-a", { title: "T", link: LINK, scope: "shared" })
    await assignTasks("user-a", { taskIds: [task.id], personIds: ["juan.perez"], assignDate: DATE })

    // Bank link edited AFTER the assignment.
    await updateBankTask("user-a", task.id, { link: "https://script.google.com/new-link" })

    const summary = await buildSummary(DATE)
    const row = summary.assignments[0]

    assert.equal(row.linkChanged, true)
    assert.equal(row.linkSnapshot, LINK) // the person still opens the original
    assert.equal(row.taskLink, "https://script.google.com/new-link")
  })

  it("does not flag ⚠ when the link is untouched", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    const task = await createBankTaskForUser("user-a", { title: "T", link: LINK, scope: "shared" })
    await assignTasks("user-a", { taskIds: [task.id], personIds: ["juan.perez"], assignDate: DATE })

    const summary = await buildSummary(DATE)

    assert.equal(summary.assignments[0].linkChanged, false)
  })

  it("exposes the assigner's username via assignedByName", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    const task = await createBankTaskForUser("user-a", { title: "T", link: LINK, scope: "shared" })
    await assignTasks("user-a", { taskIds: [task.id], personIds: ["juan.perez"], assignDate: DATE })

    const summary = await buildSummary(DATE)
    const row = summary.assignments[0]
    assert.equal(row.assignedBy, "user-a")
    assert.equal(row.assignedByName, "alice")
  })

  it("exposes null assignedByName when assigned_by points to a missing user", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    const task = await createBankTaskForUser("user-a", { title: "T", link: LINK, scope: "shared" })
    // assigned_by is NOT NULL + FK, so a deleted user is unreachable via normal
    // SQL. Disable the FK check to simulate the dangling reference and prove
    // the LEFT JOIN yields null (badge is then omitted).
    await db.execute("PRAGMA foreign_keys = OFF")
    await db.execute({
      sql: "INSERT INTO task_assignments (id, task_id, person_id, assign_date, assigned_by, link_snapshot, position, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)",
      args: ["orphan", task.id, "juan.perez", DATE, "ghost-user", LINK, new Date().toISOString()],
    })

    const summary = await buildSummary(DATE)
    const row = summary.assignments[0]
    assert.equal(row.assignedByName, null)
  })
})

describe("assignTasks service (snapshot + scope)", () => {
  it("freezes the current bank link as the snapshot", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    const task = await createBankTaskForUser("user-a", { title: "T", link: "https://script.google.com/snap-1", scope: "shared" })

    await assignTasks("user-a", { taskIds: [task.id], personIds: ["juan.perez"], assignDate: DATE })

    const rows = await db.execute({ sql: "SELECT link_snapshot FROM task_assignments WHERE task_id = ?", args: [task.id] })
    assert.equal((rows.rows[0] as unknown as { link_snapshot: string }).link_snapshot, "https://script.google.com/snap-1")
  })

  it("rejects a private task of another supervisor", async () => {
    await seedUser("user-a", "alice")
    await seedUser("user-b", "bob")
    await seedPerson("juan.perez", "Juan Perez")
    const task = await createBankTaskForUser("user-a", { title: "Privada", link: LINK, scope: "private" })

    await assert.rejects(
      () => assignTasks("user-b", { taskIds: [task.id], personIds: ["juan.perez"], assignDate: DATE }),
      /permiso/,
    )
  })

  it("rejects an invalid date and an empty person list", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    const task = await createBankTaskForUser("user-a", { title: "T", link: LINK, scope: "shared" })

    await assert.rejects(() => assignTasks("user-a", { taskIds: [task.id], personIds: ["juan.perez"], assignDate: "12/08/2026" }), /fecha/)
    await assert.rejects(() => assignTasks("user-a", { taskIds: [task.id], personIds: [], assignDate: DATE }), /persona/)
    await assert.rejects(() => assignTasks("user-a", { taskIds: [], personIds: ["juan.perez"], assignDate: DATE }), /tarea/)
  })

  it("assigns several tasks at once, in the given order", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    const t1 = await createBankTaskForUser("user-a", { title: "A", link: LINK, scope: "shared" })
    const t2 = await createBankTaskForUser("user-a", { title: "B", link: LINK, scope: "shared" })

    const { assigned } = await assignTasks("user-a", { taskIds: [t1.id, t2.id], personIds: ["juan.perez"], assignDate: DATE })
    assert.equal(assigned, 2)

    const rows = await db.execute({
      sql: `SELECT b.title, a.position
            FROM task_assignments a JOIN task_bank b ON b.id = a.task_id
            WHERE a.person_id = ? AND a.assign_date = ? ORDER BY a.position ASC`,
      args: ["juan.perez", DATE],
    })
    const titles = rows.rows.map((r) => (r as unknown as { title: string }).title)
    assert.deepEqual(titles, ["A", "B"])
  })
})
