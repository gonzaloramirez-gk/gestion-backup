/**
 * Mis tareas user flow — spec 4.x/5.x integration: passive open events
 * (two clicks = two events, first-open derived from earliest), only-today
 * visibility (ART date) and rejection of stale/cross-person assignments.
 * Session expiry itself is covered by session-expiry.test.ts (pure).
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { assignTasks, recordPersonOpen, todaysForPerson } from "@/lib/services/daily-tasks"
import { firstOpen, openCount } from "@/lib/db/repos/task-open-events"
import { createBankTaskForUser } from "@/lib/services/daily-tasks"
import { addDays, todayISO } from "@/lib/domain/date"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', 'M6', ?)",
    args: [id, username, "hash", new Date().toISOString()],
  })
}

async function seedPerson(id: string, displayName: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
    args: [id, id, displayName, new Date().toISOString()],
  })
}

const LINK = "https://script.google.com/run?task=flow"

describe("recordPersonOpen (card click → open event)", () => {
  it("records the event and redirects to the frozen link snapshot", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    const task = await createBankTaskForUser("user-a", { title: "T", link: LINK, scope: "shared" })
    await assignTasks("user-a", { taskIds: [task.id], personIds: ["juan.perez"], assignDate: todayISO() })
    const [row] = (await db.execute({ sql: "SELECT id FROM task_assignments WHERE task_id = ?", args: [task.id] })).rows as unknown as [
      { id: string },
    ]

    const outcome = await recordPersonOpen("juan.perez", row.id, { ip: "8.8.8.8", userAgent: "ua", now: new Date() })

    assert.equal(outcome.status, "opened")
    assert.equal((outcome as { redirectTo: string }).redirectTo, LINK)
    assert.equal(await openCount(row.id), 1)
    assert.ok(await firstOpen(row.id))
  })

  it("two clicks = two open events; first-open is the earliest", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    const task = await createBankTaskForUser("user-a", { title: "T", link: LINK, scope: "shared" })
    await assignTasks("user-a", { taskIds: [task.id], personIds: ["juan.perez"], assignDate: todayISO() })
    const [row] = (await db.execute({ sql: "SELECT id FROM task_assignments WHERE task_id = ?", args: [task.id] })).rows as unknown as [
      { id: string },
    ]

    // "now" relative to today (ART) so the assignment date always matches.
    const day = todayISO()
    await recordPersonOpen("juan.perez", row.id, { ip: null, userAgent: null, now: new Date(`${day}T15:30:00Z`) })
    await recordPersonOpen("juan.perez", row.id, { ip: null, userAgent: null, now: new Date(`${day}T14:10:00Z`) })

    assert.equal(await openCount(row.id), 2)
    assert.equal(await firstOpen(row.id), `${day}T14:10:00.000Z`)
  })

  it("ignores an assignment from ANOTHER day (stale card)", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    const task = await createBankTaskForUser("user-a", { title: "T", link: LINK, scope: "shared" })
    const yesterday = addDays(todayISO(), -1)
    await assignTasks("user-a", { taskIds: [task.id], personIds: ["juan.perez"], assignDate: yesterday })
    const [row] = (await db.execute({ sql: "SELECT id FROM task_assignments WHERE task_id = ?", args: [task.id] })).rows as unknown as [
      { id: string },
    ]

    const outcome = await recordPersonOpen("juan.perez", row.id, { ip: null, userAgent: null, now: new Date() })

    assert.equal(outcome.status, "no-assignment")
    assert.equal(await openCount(row.id), 0)
  })

  it("ignores an assignment that belongs to ANOTHER person", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedPerson("maria.gomez", "Maria Gomez")
    const task = await createBankTaskForUser("user-a", { title: "T", link: LINK, scope: "shared" })
    await assignTasks("user-a", { taskIds: [task.id], personIds: ["juan.perez"], assignDate: todayISO() })
    const [row] = (await db.execute({ sql: "SELECT id FROM task_assignments WHERE task_id = ?", args: [task.id] })).rows as unknown as [
      { id: string },
    ]

    const outcome = await recordPersonOpen("maria.gomez", row.id, { ip: null, userAgent: null, now: new Date() })

    assert.equal(outcome.status, "no-assignment")
    assert.equal(await openCount(row.id), 0)
  })

  it("ignores clicks from an unmatched person (personId null)", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    const task = await createBankTaskForUser("user-a", { title: "T", link: LINK, scope: "shared" })
    await assignTasks("user-a", { taskIds: [task.id], personIds: ["juan.perez"], assignDate: todayISO() })
    const [row] = (await db.execute({ sql: "SELECT id FROM task_assignments WHERE task_id = ?", args: [task.id] })).rows as unknown as [
      { id: string },
    ]

    const outcome = await recordPersonOpen(null, row.id, { ip: null, userAgent: null, now: new Date() })

    assert.equal(outcome.status, "no-assignment")
    assert.equal(await openCount(row.id), 0)
  })
})

describe("todaysForPerson (spec 5.x — today only, ART date)", () => {
  it("lists only TODAY's assignments when other days exist", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    const task = await createBankTaskForUser("user-a", { title: "T", link: LINK, scope: "shared" })
    await assignTasks("user-a", { taskIds: [task.id], personIds: ["juan.perez"], assignDate: addDays(todayISO(), -1) })
    await assignTasks("user-a", { taskIds: [task.id], personIds: ["juan.perez"], assignDate: todayISO() })

    const today = await todaysForPerson("juan.perez")

    assert.equal(today.length, 1)
    assert.equal(today[0].assignDate, todayISO())
  })

  it("returns an empty list for a person without assignments", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    assert.deepEqual(await todaysForPerson("juan.perez"), [])
  })
})
