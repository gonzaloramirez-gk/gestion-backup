/** Incremental hourly maintenance parity with the original raw GROUP BY. */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"
import { join } from "node:path"
import { MIGRATIONS_DIR } from "@/lib/db/paths"
import { insertSheetRows, recomputeHourlyStartsForDates } from "@/lib/db/repos/task-sheets"
import { insertTask } from "@/lib/db/repos/tasks"
import { resetDb, testDb } from "./helpers/db"

const DAY = "2026-08-10"
const SHEET_URL = "https://docs.google.com/spreadsheets/d/hourly-incremental/edit?gid=0"
let db: Client

beforeEach(async () => { await resetDb(); db = await testDb() })

function row(start: string | null, sortOrder: number) {
  return { memberId: "m1", date: DAY, result: "done", timestampStart: start,
    timestampEnd: start && `${DAY} 10:00:00`, elapsedSeconds: 60, sortOrder }
}

async function aggregate(taskId: string) {
  const result = await db.execute({
    sql: "SELECT member_id, date, hour, starts FROM task_hourly_starts WHERE task_id = ? ORDER BY member_id, date, hour",
    args: [taskId],
  })
  return result.rows.map((r) => [String(r.member_id), String(r.date), Number(r.hour), Number(r.starts)])
}

async function raw(taskId: string) {
  const result = await db.execute({
    sql: `SELECT member_id, date, CAST(substr(timestamp_start, 12, 2) AS INTEGER) AS hour,
                 COUNT(*) AS starts FROM task_sheet_rows
          WHERE task_id = ? AND timestamp_start IS NOT NULL
          GROUP BY member_id, date, hour ORDER BY member_id, date, hour`,
    args: [taskId],
  })
  return result.rows.map((r) => [String(r.member_id), String(r.date), Number(r.hour), Number(r.starts)])
}

describe("incremental hourly projection", () => {
  it("is current after consecutive pushes and duplicate INSERT OR IGNORE", async () => {
    const task = await insertTask("user-a", { title: "Incremental", sheetUrl: SHEET_URL })
    await insertSheetRows(task.id, [row(`${DAY} 09:00:00`, 1)])
    assert.deepEqual(await aggregate(task.id), [["m1", DAY, 9, 1]])
    await insertSheetRows(task.id, [row(`${DAY} 09:30:00`, 2)])
    assert.deepEqual(await aggregate(task.id), [["m1", DAY, 9, 2]])
    await insertSheetRows(task.id, [row(`${DAY} 09:30:00`, 2)])
    assert.deepEqual(await aggregate(task.id), await raw(task.id))
  })

  it("tracks NULL, legacy timestamp, grouping-key corrections and DELETE exactly", async () => {
    const task = await insertTask("user-a", { title: "Corrections", sheetUrl: SHEET_URL })
    await insertSheetRows(task.id, [row(null, 1), row("12:08:34 p.m.", 2)])
    assert.deepEqual(await aggregate(task.id), await raw(task.id))
    const ids = await db.execute({
      sql: "SELECT id FROM task_sheet_rows WHERE task_id = ? ORDER BY sort_order",
      args: [task.id],
    })
    await db.execute({
      sql: "UPDATE task_sheet_rows SET timestamp_start = ? WHERE id = ?",
      args: [`${DAY} 09:00:00`, ids.rows[0].id],
    })
    assert.deepEqual(await aggregate(task.id), await raw(task.id))
    await db.execute({
      sql: "UPDATE task_sheet_rows SET member_id = 'm2', date = '2026-08-11', timestamp_start = ? WHERE id = ?",
      args: ["2026-08-11 11:00:00", ids.rows[1].id],
    })
    assert.deepEqual(await aggregate(task.id), await raw(task.id))
    await db.execute({ sql: "DELETE FROM task_sheet_rows WHERE id = ?", args: [ids.rows[0].id] })
    assert.deepEqual(await aggregate(task.id), await raw(task.id))
  })

  it("explicit repair rebuilds without cooldown or double counting", async () => {
    const task = await insertTask("user-a", { title: "Repair", sheetUrl: SHEET_URL })
    await insertSheetRows(task.id, [row(`${DAY} 09:00:00`, 1)])
    await db.execute({ sql: "UPDATE task_hourly_starts SET starts = 99 WHERE task_id = ?", args: [task.id] })
    await recomputeHourlyStartsForDates(task.id, [DAY, DAY])
    assert.deepEqual(await aggregate(task.id), await raw(task.id))
  })

  it("migration reconciles preexisting stale rows before incremental writes", async () => {
    const task = await insertTask("user-a", { title: "Reconcile", sheetUrl: SHEET_URL })
    await insertSheetRows(task.id, [row(`${DAY} 09:00:00`, 1)])
    await db.execute({ sql: "UPDATE task_hourly_starts SET starts = 99 WHERE task_id = ?", args: [task.id] })
    const migration = readFileSync(join(MIGRATIONS_DIR, "089_task_hourly_starts_incremental.sql"), "utf8")
    await db.executeMultiple(migration)
    assert.deepEqual(await aggregate(task.id), await raw(task.id))
    await insertSheetRows(task.id, [row(`${DAY} 09:30:00`, 2)])
    assert.deepEqual(await aggregate(task.id), await raw(task.id))
  })

  it("explicit repair DELETE seeks by task and date", async () => {
    const plan = await db.execute({
      sql: "EXPLAIN QUERY PLAN DELETE FROM task_hourly_starts WHERE task_id = ? AND date IN (?)",
      args: ["t", DAY],
    })
    assert.match(
      plan.rows.map((r) => String(r.detail)).join(" "),
      /idx_task_hourly_starts_task_date.*task_id=\?.*date=\?/,
    )
  })
})
