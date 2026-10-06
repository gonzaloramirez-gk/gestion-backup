/**
 * Parity harness for the hourly-starts aggregate (change
 * `analytics-hourly-aggregate`, W1).
 *
 * HARD gate: `/analytics` output must be byte-identical. The aggregate
 * (`task_hourly_starts`) is compared against the RAW query it replaces, both
 * `assert.deepEqual` AND `JSON.stringify` byte equality — the latter catches a
 * changed `Record` key insertion order (R2).
 *
 * The raw baseline below is the pre-change query + JS shaping, verbatim: it
 * uses the same R1 predicate (`timestamp_start IS NOT NULL`) and NO member
 * push-down (the JS filter), so agreement also proves the celula push-down is
 * inert.
 *
 * Patrón node:test + temp-file libsql (tests/helpers/db.ts). Run with
 * `--test-force-exit` (Windows libsql native finalizer).
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { MIGRATIONS_DIR } from "@/lib/db/paths"
import { mutate, query } from "@/lib/db/query"
import { insertSheetRows, recomputeHourlyStartsForDates } from "@/lib/db/repos/task-sheets"
import { deleteTaskById, insertTask } from "@/lib/db/repos/tasks"
import { getTaskAnalytics, type HourlyRhythm } from "@/lib/services/analytics"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

const SHEET_URL = "https://docs.google.com/spreadsheets/d/hourly-agg/edit?gid=0"
const WORK_START_HOUR = 9
const WORK_END_HOUR = 17

type SheetRowInput = {
  memberId: string
  date: string
  result: string
  timestampStart: string | null
  timestampEnd: string | null
  elapsedSeconds: number | null
  sortOrder: number
}

/** Canonical timestamped row: `YYYY-MM-DD HH:MM:SS`. */
function row(
  memberId: string,
  date: string,
  start: string,
  end: string,
  sortOrder: number,
): SheetRowInput {
  return {
    memberId,
    date,
    result: "done",
    timestampStart: `${date} ${start}`,
    timestampEnd: `${date} ${end}`,
    elapsedSeconds: 60,
    sortOrder,
  }
}

/**
 * The pre-change raw query + JS shaping (`queryHourlyByDate` before this
 * change). NO push-down: params are `[taskId]` only and the celula filter is
 * applied in JS, exactly as the original did.
 */
async function rawHourlyByDate(
  taskId: string,
  memberIds?: Set<string>,
): Promise<Record<string, HourlyRhythm[]>> {
  if (memberIds && memberIds.size === 0) return {}
  const rows = await query<{ member_id: string; date: string; hour: number; starts: number }>(
    `SELECT member_id, date,
            CAST(substr(timestamp_start, 12, 2) AS INTEGER) AS hour,
            COUNT(*) AS starts
     FROM task_sheet_rows
     WHERE task_id = ? AND timestamp_start IS NOT NULL
     GROUP BY member_id, date, hour
     ORDER BY date ASC, hour ASC`,
    [taskId],
  )

  const byDate = new Map<string, Map<number, number>>()
  for (const row of rows) {
    if (memberIds && !memberIds.has(row.member_id)) continue
    let byHour = byDate.get(row.date)
    if (!byHour) {
      byHour = new Map()
      byDate.set(row.date, byHour)
    }
    byHour.set(row.hour, (byHour.get(row.hour) ?? 0) + row.starts)
  }

  const result: Record<string, HourlyRhythm[]> = {}
  for (const [date, byHour] of byDate) {
    const series: HourlyRhythm[] = []
    for (let h = WORK_START_HOUR; h <= WORK_END_HOUR; h++) {
      series.push({ hour: h, starts: byHour.get(h) ?? 0 })
    }
    result[date] = series
  }
  return result
}

/** Aggregate-backed read path (the code under test). */
async function aggregateHourly(
  taskId: string,
  members: Array<{ id: string; name: string; celula?: string | null }>,
  celula?: string | null,
): Promise<Record<string, HourlyRhythm[]>> {
  return (await getTaskAnalytics(taskId, members, celula)).hourlyByDate
}

/** deepEqual + byte-identical JSON (key order included) — the HARD gate. */
function assertParity(
  actual: Record<string, HourlyRhythm[]>,
  expected: Record<string, HourlyRhythm[]>,
  label: string,
): void {
  assert.deepEqual(actual, expected, `${label}: deepEqual`)
  assert.equal(
    JSON.stringify(actual),
    JSON.stringify(expected),
    `${label}: JSON.stringify byte equality (key order must match)`,
  )
}

function startsAt(series: HourlyRhythm[] | undefined, hour: number): number | undefined {
  return series?.find((point) => point.hour === hour)?.starts
}

describe("parity: aggregate read vs raw GROUP BY (HARD gate)", () => {
  it("full task: deepEqual AND byte-identical JSON including key order", async () => {
    const task = await insertTask("user-a", { title: "M6", sheetUrl: SHEET_URL })
    // Deliberately shuffled input order: the result key order must come from
    // the query ORDER BY (date ASC), not from insertion order.
    await insertSheetRows(task.id, [
      row("m2", "2026-08-12", "10:00:00", "10:05:00", 1),
      row("m1", "2026-08-10", "09:00:00", "09:05:00", 1),
      row("m3", "2026-08-11", "15:00:00", "15:05:00", 1),
      row("m1", "2026-08-11", "09:30:00", "09:35:00", 1),
      row("m2", "2026-08-10", "09:10:00", "09:15:00", 1),
      row("m1", "2026-08-10", "09:30:00", "09:35:00", 2),
      row("m3", "2026-08-10", "10:00:00", "10:05:00", 2),
    ])

    const members = [
      { id: "m1", name: "M1" },
      { id: "m2", name: "M2" },
      { id: "m3", name: "M3" },
    ]
    const aggregate = await aggregateHourly(task.id, members)
    const raw = await rawHourlyByDate(task.id)

    assertParity(aggregate, raw, "full task")
    assert.deepEqual(Object.keys(aggregate), ["2026-08-10", "2026-08-11", "2026-08-12"])
    assert.equal(startsAt(aggregate["2026-08-10"], 9), 3)
  })

  it("celula subset matches raw for visible members; empty celula returns {}", async () => {
    const task = await insertTask("user-a", { title: "Celula", sheetUrl: SHEET_URL })
    await insertSheetRows(task.id, [
      row("m1", "2026-08-10", "09:00:00", "09:05:00", 1),
      row("m1", "2026-08-10", "09:30:00", "09:35:00", 2),
      row("m2", "2026-08-10", "09:10:00", "09:15:00", 1),
      row("m3", "2026-08-10", "11:00:00", "11:05:00", 1),
      row("m3", "2026-08-11", "11:00:00", "11:05:00", 1),
    ])

    const members = [
      { id: "m1", name: "M1", celula: "A" },
      { id: "m2", name: "M2", celula: "B" },
      { id: "m3", name: "M3", celula: "A" },
    ]
    const aggregate = await aggregateHourly(task.id, members, "A")
    const raw = await rawHourlyByDate(task.id, new Set(["m1", "m3"]))

    assertParity(aggregate, raw, "celula A")
    assert.equal(startsAt(aggregate["2026-08-10"], 9), 2)
    assert.equal(startsAt(aggregate["2026-08-10"], 11), 1)

    // No member in the requested celula → early return {} (raw does the same).
    assert.deepEqual(await aggregateHourly(task.id, members, "Z"), {})
  })

  it("per-task isolation: same date/hour across two tasks", async () => {
    const t1 = await insertTask("user-a", { title: "T1", sheetUrl: SHEET_URL })
    const t2 = await insertTask("user-a", { title: "T2", sheetUrl: SHEET_URL })
    await insertSheetRows(t1.id, [
      row("m1", "2026-08-10", "09:00:00", "09:05:00", 1),
      row("m1", "2026-08-10", "09:30:00", "09:35:00", 2),
    ])
    await insertSheetRows(t2.id, [row("m1", "2026-08-10", "09:00:00", "09:05:00", 1)])

    const members = [{ id: "m1", name: "M1" }]
    const a1 = await aggregateHourly(t1.id, members)
    const a2 = await aggregateHourly(t2.id, members)

    assertParity(a1, await rawHourlyByDate(t1.id), "task 1")
    assertParity(a2, await rawHourlyByDate(t2.id), "task 2")
    assert.equal(startsAt(a1["2026-08-10"], 9), 2)
    assert.equal(startsAt(a2["2026-08-10"], 9), 1)
  })
})

describe("edge cases: timestamp shapes match raw (R1)", () => {
  it("NULL, '' and legacy '12:08:34 p.m.' parity; only 9..17 render", async () => {
    const task = await insertTask("user-a", { title: "Edge", sheetUrl: SHEET_URL })
    await insertSheetRows(task.id, [
      row("m1", "2026-08-10", "09:00:00", "09:05:00", 1), // hour 9 (in window)
      row("m1", "2026-08-10", "17:30:00", "17:35:00", 2), // hour 17 (in window)
      row("m1", "2026-08-10", "08:00:00", "08:05:00", 3), // hour 8 (out of window)
      row("m1", "2026-08-10", "18:00:00", "18:05:00", 4), // hour 18 (out of window)
      // NULL timestamp — excluded by the R1 predicate.
      {
        memberId: "m1",
        date: "2026-08-10",
        result: "done",
        timestampStart: null,
        timestampEnd: null,
        elapsedSeconds: null,
        sortOrder: 5,
      },
      // '' — NOT NULL, so it counts, and substr('',12,2) casts to hour 0.
      {
        memberId: "m1",
        date: "2026-08-10",
        result: "done",
        timestampStart: "",
        timestampEnd: "",
        elapsedSeconds: 0, // distinct content key vs the NULL row (dedupe)
        sortOrder: 6,
      },
      // Legacy unnormalized format: substr(...,12,2) = 'm.' → hour 0.
      {
        memberId: "m1",
        date: "2026-08-10",
        result: "done",
        timestampStart: "12:08:34 p.m.",
        timestampEnd: "12:20:00 p.m.",
        elapsedSeconds: null,
        sortOrder: 7,
      },
    ])

    const aggregate = await aggregateHourly(task.id, [{ id: "m1", name: "M1" }])
    const raw = await rawHourlyByDate(task.id)
    assertParity(aggregate, raw, "edge formats")

    const series = aggregate["2026-08-10"]
    assert.deepEqual(
      series?.map((point) => point.hour),
      [9, 10, 11, 12, 13, 14, 15, 16, 17],
    )
    assert.equal(startsAt(series, 9), 1)
    assert.equal(startsAt(series, 17), 1)
    // NULL / '' / legacy never leak a start into the rendered 9..17 series.
    for (const h of [10, 11, 12, 13, 14, 15, 16]) {
      assert.equal(startsAt(series, h), 0, `hour ${h} must be 0`)
    }
  })
})

describe("write-path maintenance", () => {
  it("timestamp backfill moves the hour and the aggregate follows", async () => {
    const task = await insertTask("user-a", { title: "Backfill", sheetUrl: SHEET_URL })
    // First sync: the row has no usable timestamp.
    await insertSheetRows(task.id, [
      {
        memberId: "m1",
        date: "2026-08-10",
        result: "done",
        timestampStart: null,
        timestampEnd: null,
        elapsedSeconds: null,
        sortOrder: 1,
      },
    ])
    // Second sync: the SAME row now carries a real timestamp → the conditional
    // backfill UPDATE fires and the hour bucket must move.
    await insertSheetRows(task.id, [row("m1", "2026-08-10", "11:00:00", "11:05:00", 1)])

    const aggregate = await aggregateHourly(task.id, [{ id: "m1", name: "M1" }])
    assertParity(aggregate, await rawHourlyByDate(task.id), "after backfill")
    assert.equal(startsAt(aggregate["2026-08-10"], 11), 1)
    assert.equal(
      Number(
        (
          await query<{ n: number }>(
            "SELECT COUNT(*) AS n FROM task_sheet_rows WHERE task_id = ? AND timestamp_start IS NULL",
            [task.id],
          )
        )[0]?.n,
      ),
      0,
      "the backfill UPDATE should have stamped the NULL row",
    )
  })

  it("deleteTaskById cascades task_hourly_starts", async () => {
    const task = await insertTask("user-a", { title: "Cascade", sheetUrl: SHEET_URL })
    await insertSheetRows(task.id, [row("m1", "2026-08-10", "09:00:00", "09:05:00", 1)])

    const before = Number(
      (
        await query<{ n: number }>("SELECT COUNT(*) AS n FROM task_hourly_starts WHERE task_id = ?", [
          task.id,
        ])
      )[0]?.n,
    )
    assert.ok(before > 0, "aggregate should have rows before delete")

    await deleteTaskById(task.id)

    const after = Number(
      (
        await query<{ n: number }>("SELECT COUNT(*) AS n FROM task_hourly_starts WHERE task_id = ?", [
          task.id,
        ])
      )[0]?.n,
    )
    assert.equal(after, 0)
  })

  it("no-op sync skips the aggregate recompute batch entirely (S-4 write budget)", async () => {
    const task = await insertTask("user-a", { title: "NoOp", sheetUrl: SHEET_URL })
    const rows = [row("m1", "2026-08-10", "09:00:00", "09:05:00", 1)]
    assert.deepEqual(await insertSheetRows(task.id, rows), {
      inserted: 1,
      updated: 0,
      colisiones: 0,
      slotsReasignados: 0,
    })

    // Count the write batches the second (no-op) call issues. With the S-4 gate
    // the aggregate DELETE+INSERT must not run at all: inserted === updated === 0.
    const originalBatch = db.batch.bind(db)
    let batches = 0
    db.batch = ((...args: Parameters<Client["batch"]>) => {
      batches += 1
      return originalBatch(...args)
    }) as Client["batch"]
    try {
      assert.deepEqual(await insertSheetRows(task.id, rows), {
        inserted: 0,
        updated: 0,
        colisiones: 0,
        slotsReasignados: 0,
      })
    } finally {
      db.batch = originalBatch
    }
    assert.equal(batches, 0, "a no-op sync must not write the aggregate")

    // The aggregate is still correct after the skipped no-op.
    const members = [{ id: "m1", name: "M1" }]
    const aggregate = await aggregateHourly(task.id, members)
    assertParity(aggregate, await rawHourlyByDate(task.id), "no-op sync")
    assert.equal(startsAt(aggregate["2026-08-10"], 9), 1)
  })
})

describe("maintenance-script recompute contracts (runtime coverage)", () => {
  /**
   * Coverage boundary: `scripts/remediate-dup-rows.ts` and
   * `scripts/consolidate-m6.ts` call `main()` at module load and
   * `process.exit()`, so they cannot be imported into an offline test. These
   * tests drive the EXACT statements those scripts run against `testDb()`
   * (copied verbatim — see the file:line notes) followed by the exported
   * `recomputeHourlyStartsForDates` contract they rely on, then assert the
   * aggregate stays identical to the raw GROUP BY (R2 parity). They prove the
   * recompute wiring; the scripts' CLI plumbing (argv/confirm/dry-run) is out
   * of scope.
   */

  it("recompute after the origin-duplicate DELETE (remediate-dup-rows contract)", async () => {
    const task = await insertTask("user-a", { title: "Remediate", sheetUrl: SHEET_URL })
    const targetDate = "2026-08-10"
    const members = [{ id: "m1", name: "M1" }]
    await insertSheetRows(task.id, [row("m1", targetDate, "09:00:00", "09:05:00", 1)])

    // The origin duplicate: the SAME content group as the row above, at a
    // different physical position (sort_order) — what the script deletes.
    // Inserted raw to bypass the app-level content dedupe in insertSheetRows.
    await db.execute({
      sql: `INSERT INTO task_sheet_rows
              (task_id, member_id, date, result, timestamp_start, timestamp_end, elapsed_seconds, sort_order)
            VALUES (?, 'm1', ?, 'done', ?, ?, 60, 99)`,
      args: [task.id, targetDate, `${targetDate} 09:00:00`, `${targetDate} 09:05:00`],
    })
    // Establish the pre-delete aggregate WITH the copy counted (a real sync
    // recomputes when the copy lands).
    await recomputeHourlyStartsForDates(task.id, [targetDate])
    assert.equal(startsAt((await aggregateHourly(task.id, members))[targetDate], 9), 2)

    // Verbatim from scripts/remediate-dup-rows.ts:100-108.
    const deleted = await mutate(
      `DELETE FROM task_sheet_rows
       WHERE date = ? AND id NOT IN (
         SELECT MIN(id) FROM task_sheet_rows WHERE date = ?
         GROUP BY task_id, member_id, date, result, timestamp_start, timestamp_end, elapsed_seconds,
                  detail_json, offering_att_valor_decision, rival_att_valor_decision
       )`,
      [targetDate, targetDate],
    )
    assert.equal(deleted, 1, "exactly the duplicate copy is deleted")

    // Wiring under test: scripts/remediate-dup-rows.ts:114-123.
    await recomputeHourlyStartsForDates(task.id, [targetDate])

    const aggregate = await aggregateHourly(task.id, members)
    assertParity(aggregate, await rawHourlyByDate(task.id), "after duplicate DELETE")
    assert.equal(
      startsAt(aggregate[targetDate], 9),
      1,
      "the deleted copy must leave the histogram",
    )
  })

  it("recompute both task_ids after the remap (consolidate-m6 contract)", async () => {
    const canonical = await insertTask("user-a", { title: "M6", sheetUrl: SHEET_URL })
    const duplicate = await insertTask("user-b", { title: "M6", sheetUrl: SHEET_URL })
    const members = [
      { id: "m1", name: "M1" },
      { id: "m2", name: "M2" },
    ]
    await insertSheetRows(canonical.id, [row("m1", "2026-08-10", "09:00:00", "09:05:00", 1)])
    await insertSheetRows(duplicate.id, [
      row("m2", "2026-08-10", "10:00:00", "10:05:00", 1),
      row("m2", "2026-08-11", "11:00:00", "11:05:00", 1),
    ])

    // Verbatim from scripts/consolidate-m6.ts:217-227.
    const dupDates = (
      await query<{ date: string }>("SELECT DISTINCT date FROM task_sheet_rows WHERE task_id = ?", [
        duplicate.id,
      ])
    ).map((r) => r.date)
    assert.deepEqual([...dupDates].sort(), ["2026-08-10", "2026-08-11"])
    await mutate("UPDATE task_sheet_rows SET task_id = ? WHERE task_id = ?", [
      canonical.id,
      duplicate.id,
    ])
    if (dupDates.length > 0) {
      await recomputeHourlyStartsForDates(canonical.id, dupDates)
      await recomputeHourlyStartsForDates(duplicate.id, dupDates)
    }

    const canonicalAgg = await aggregateHourly(canonical.id, members)
    assertParity(canonicalAgg, await rawHourlyByDate(canonical.id), "canonical after remap")
    assert.equal(startsAt(canonicalAgg["2026-08-10"], 9), 1)
    assert.equal(startsAt(canonicalAgg["2026-08-10"], 10), 1)
    assert.equal(startsAt(canonicalAgg["2026-08-11"], 11), 1)

    const duplicateAgg = await aggregateHourly(duplicate.id, members)
    assertParity(duplicateAgg, await rawHourlyByDate(duplicate.id), "duplicate after remap")
    assert.deepEqual(duplicateAgg, {}, "the duplicate must keep no aggregate rows")
  })
})

describe("migration 075", () => {
  it("re-run is idempotent (row count + checksum unchanged)", async () => {
    const task = await insertTask("user-a", { title: "Idem", sheetUrl: SHEET_URL })
    await insertSheetRows(task.id, [
      row("m1", "2026-08-10", "09:00:00", "09:05:00", 1),
      row("m1", "2026-08-10", "09:30:00", "09:35:00", 2),
      row("m2", "2026-08-11", "10:00:00", "10:05:00", 1),
      row("m3", "2026-08-12", "15:00:00", "15:05:00", 1),
    ])

    const readAll = () =>
      query<{ task_id: string; member_id: string; date: string; hour: number; starts: number }>(
        `SELECT task_id, member_id, date, hour, starts FROM task_hourly_starts
         ORDER BY task_id, member_id, date, hour`,
      )
    const checksum = (rows: Array<Record<string, unknown>>): string =>
      rows.map((r) => `${r.task_id}|${r.member_id}|${r.date}|${r.hour}|${r.starts}`).join("\n")

    const before = await readAll()
    assert.ok(before.length > 0)

    const migrationSql = readFileSync(
      join(MIGRATIONS_DIR, "075_task_hourly_starts.sql"),
      "utf8",
    )
    await db.executeMultiple(migrationSql)

    const after = await readAll()
    assert.equal(after.length, before.length)
    assert.equal(checksum(after), checksum(before))
    assert.deepEqual(after, before)
  })
})

describe("queryDailySeries regression guard", () => {
  it("daily still reads task_daily_stats ORDER BY date ASC, rowid ASC", async () => {
    const task = await insertTask("user-a", { title: "Daily", sheetUrl: SHEET_URL })
    // Two rows on the same date: the running pairwise mean depends on the
    // date,rowid order (10 → (10+20)/2 = 15).
    await db.execute({
      sql: "INSERT INTO task_daily_stats (task_id, member_id, date, result, count, avg_elapsed_seconds) VALUES (?, ?, ?, 'done', ?, ?)",
      args: [task.id, "m1", "2026-08-10", 3, 10],
    })
    await db.execute({
      sql: "INSERT INTO task_daily_stats (task_id, member_id, date, result, count, avg_elapsed_seconds) VALUES (?, ?, ?, 'done', ?, ?)",
      args: [task.id, "m2", "2026-08-10", 4, 20],
    })

    const daily = (await getTaskAnalytics(task.id, [])).daily
    assert.deepEqual(daily, [
      { date: "2026-08-10", doneCount: 7, totalGapSeconds: 0, avgElapsedSeconds: 15 },
    ])

    // Source guard: the daily query is still raw and pinned to date,rowid.
    const source = readFileSync(join(process.cwd(), "lib/services/analytics.ts"), "utf8")
    assert.match(
      source,
      /FROM task_daily_stats[\s\S]*?ORDER BY date ASC, rowid ASC/,
      "queryDailySeries must keep its raw, order-pinned form",
    )
  })
})
