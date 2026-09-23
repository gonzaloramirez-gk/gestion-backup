/**
 * Tareas centrales — task 3.3: CRUD sin scope de tenant, created_by
 * preservado en ediciones, cascada de task_goals al borrar, sync stamps
 * globales y username del creador en el join.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { deleteTaskById, getLastSyncedAt, getTaskById, insertTask, listTasks, setTaskLastSyncedAt } from "@/lib/db/repos/tasks"
import { insertTaskGoal, listTaskDayFirstRows, replaceTaskSheetMembers, upsertDayStat, upsertTaskDayFirstRow } from "@/lib/db/repos/task-sheets"
import { getAllTasks, createTask, updateTask, deleteTask } from "@/lib/services/tasks"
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

const SHEET_URL = "https://docs.google.com/spreadsheets/d/central-test-1/edit?gid=0"

describe("central tasks (tenant-independent CRUD)", () => {
  it("lists tasks of every creator (no tenant filter)", async () => {
    await seedUser("user-a", "alice")
    await seedUser("user-b", "bob")
    const taskA = await insertTask("user-a", { title: "Tarea de A" })
    const taskB = await insertTask("user-b", { title: "Tarea de B" })

    const all = await listTasks()

    const ids = all.map((task) => task.id)
    assert.ok(ids.includes(taskA.id))
    assert.ok(ids.includes(taskB.id))
    // El servicio global expone lo mismo.
    assert.equal((await getAllTasks()).length, 2)
  })

  it("lets any supervisor edit any task, preserving created_by", async () => {
    await seedUser("user-a", "alice")
    await seedUser("user-b", "bob")
    const task = await insertTask("user-a", { title: "Original", sheetUrl: SHEET_URL })

    const updated = await updateTask(task.id, {
      title: "Editada por B",
      sheetUrl: SHEET_URL,
    })

    assert.equal(updated.title, "Editada por B")
    assert.equal(updated.createdBy, "user-a")
    assert.equal(updated.sheetUrl, SHEET_URL)
  })

  it("exposes the creator username (join users) for 'creada por'", async () => {
    await seedUser("user-a", "alice")
    const task = await insertTask("user-a", { title: "T1" })

    const reloaded = await getTaskById(task.id)

    assert.equal(reloaded?.createdBy, "user-a")
    assert.equal(reloaded?.createdByUsername, "alice")
  })

  it("deletes a task and cascades EVERY tenant's goals + sheet data", async () => {
    await seedUser("user-a", "alice")
    await seedUser("user-b", "bob")
    const task = await insertTask("user-a", { title: "T1", sheetUrl: SHEET_URL })
    await replaceTaskSheetMembers(task.id, [{ memberId: "member-ghost", sheetUser: "ghost" }])
    await upsertDayStat(task.id, "member-ghost", "2026-08-10", "done", 4)
    await upsertTaskDayFirstRow(task.id, "member-ghost", "2026-08-10", {
      timestampStart: "2026-08-10 09:00:00",
      timestampEnd: "2026-08-10 09:30:00",
      elapsedSeconds: 1800,
      result: "done",
    })
    // Objetivos de DOS tenants distintos sobre la misma tarea.
    const goalA = await insertTaskGoal("user-a", { taskId: task.id, name: "Meta A", target: 10, type: "daily" })
    const goalB = await insertTaskGoal("user-b", { taskId: task.id, name: "Meta B", target: 10, type: "daily" })

    const deleted = await deleteTaskById(task.id)

    assert.equal(deleted, true)
    assert.equal(await getTaskById(task.id), undefined)
    const goals = await db.execute({ sql: "SELECT COUNT(*) AS n FROM task_goals WHERE id IN (?, ?)", args: [goalA.id, goalB.id] })
    assert.equal((goals.rows[0] as unknown as { n: number }).n, 0)
    const members = await db.execute({ sql: "SELECT COUNT(*) AS n FROM task_sheet_members WHERE task_id = ?", args: [task.id] })
    assert.equal((members.rows[0] as unknown as { n: number }).n, 0)
    const stats = await db.execute({ sql: "SELECT COUNT(*) AS n FROM task_daily_stats WHERE task_id = ?", args: [task.id] })
    assert.equal((stats.rows[0] as unknown as { n: number }).n, 0)
    const firstRows = await listTaskDayFirstRows(task.id)
    assert.equal(firstRows.length, 0)
  })

  it("service delete throws when the task is gone", async () => {
    await seedUser("user-a", "alice")
    await assert.rejects(() => deleteTask("task-missing"), /no encontrada/)
  })

  it("sync stamps and last-synced are global (no tenant)", async () => {
    await seedUser("user-a", "alice")
    const task = await insertTask("user-a", { title: "T1", sheetUrl: SHEET_URL })

    assert.equal(await getLastSyncedAt(), null)
    await setTaskLastSyncedAt(task.id, "2026-08-10T12:00:00.000Z")

    const after = await getLastSyncedAt()
    assert.equal(after, "2026-08-10T12:00:00.000Z")
    const reloaded = await getTaskById(task.id)
    assert.equal(reloaded?.lastSyncedAt, "2026-08-10T12:00:00.000Z")
  })
})

describe("createTask service", () => {
  it("records the creator and normalizes the sheet URL", async () => {
    await seedUser("user-a", "alice")
    const task = await createTask("user-a", { title: "  Nueva  ", sheetUrl: ` ${SHEET_URL} `, maxGapToleranceSeconds: 120 })

    assert.equal(task.title, "Nueva")
    assert.equal(task.createdBy, "user-a")
    assert.equal(task.sheetUrl, SHEET_URL)
    assert.equal(task.maxGapToleranceSeconds, 120)
  })

  it("rejects empty titles and invalid sheet URLs", async () => {
    await seedUser("user-a", "alice")
    await assert.rejects(() => createTask("user-a", { title: "  ", maxGapToleranceSeconds: 120 }), /obligatorio/)
    await assert.rejects(
      () => createTask("user-a", { title: "T", sheetUrl: "https://example.com/nope", maxGapToleranceSeconds: 120 }),
      /planilla de Google Sheets válida/,
    )
  })
})
