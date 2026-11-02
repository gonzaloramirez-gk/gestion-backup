/**
 * Narrow read-path projection for the baches overview (optimización de reads
 * 2026-09-28).
 *
 * The hot render query was the per-task `SELECT * … WHERE task_id = ? AND
 * date IN (…)` loop in `loadBachesOverview` (one round trip per active task)
 * materializing columns nobody on that path reads. This file PINS SEMANTIC
 * EQUIVALENCE of the replacement:
 *
 * 1. Repo level: `listSheetRowSpansByDates` (single task) and
 *    `listSheetRowSpansByTaskIds` (batch, ONE query, grouped in JS) return, per
 *    task, the exact same row sequence (order + the 4 consumed fields:
 *    memberId, date, timestampStart, timestampEnd) as the historical wide
 *    `listSheetRowsByDates`.
 * 2. Service level: feeding `aggregateBachesOverview` the batch-derived spans
 *    produces byte-identical output (gap windows, seconds, counts, coverage/
 *    switches) to feeding it the wide-derived rows.
 *
 * The fixture covers the two order-sensitive shapes:
 * - same-start "lote": the gap goes finish→finish and which row is `prev` is
 *   decided ONLY by `sort_order` (the projection must keep ORDER BY sort_order);
 * - the Mailén 2026-09-28 cross-task cover: a second task's window falls
 *   inside the first task's gap and must stay a switch on both derivations.
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import {
  listSheetRowSpansByDates,
  listSheetRowSpansByTaskIds,
  listSheetRowsByDates,
} from "@/lib/db/repos/task-sheets"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows } from "@/lib/db/repos/task-sheets"
import {
  aggregateBachesOverview,
  type BacheCelulaGroup,
} from "@/lib/services/baches-overview"
import type { TaskSheetRowSpan, TaskSheetRowSpanWithTask } from "@/lib/domain"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

const D1 = "2026-08-03"
const D2 = "2026-08-04"
const D3 = "2026-08-05"
const DATES = [D1, D2, D3]

async function seedUser(id: string, username: string, celula: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, 'hash', 'supervisor', ?, ?)",
    args: [id, username, celula, new Date().toISOString()],
  })
}

async function seedMember(userId: string, name: string): Promise<string> {
  const member = await insertMember(userId, {
    name,
    role: "",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt: "2026-01-01",
  })
  return member.id
}

type SeedRow = { memberId: string; date: string; start: string; end: string; sortOrder: number }

async function seedRows(taskId: string, rows: SeedRow[]): Promise<void> {
  await insertSheetRows(
    taskId,
    rows.map((row) => ({
      memberId: row.memberId,
      date: row.date,
      result: "done",
      timestampStart: `${row.date} ${row.start}`,
      timestampEnd: `${row.date} ${row.end}`,
      elapsedSeconds: 60,
      sortOrder: row.sortOrder,
    })),
  )
}

/** The narrow projection of a wide row — the oracle the new read must match. */
function project(rows: readonly TaskSheetRowSpan[]): TaskSheetRowSpan[] {
  return rows.map((row) => ({
    memberId: row.memberId,
    date: row.date,
    timestampStart: row.timestampStart,
    timestampEnd: row.timestampEnd,
  }))
}

function groupByTask(spans: TaskSheetRowSpanWithTask[]): Map<string, TaskSheetRowSpan[]> {
  const byTask = new Map<string, TaskSheetRowSpan[]>()
  for (const span of spans) {
    const list = byTask.get(span.taskId)
    if (list) list.push(span)
    else byTask.set(span.taskId, [span])
  }
  return byTask
}

/**
 * Fixture: 3 tasks / 3 dates / 2 members.
 *
 * task-lote (m6): a same-start lote on D1 (09:00→09:10 + 09:00→09:40 → gap
 *   09:10→09:40 = 30'), a sequential 30' gap on D2 (09:05→09:35) and another
 *   lote on D3 (10:00→10:10 + 10:00→10:45 → gap 10:10→10:45 = 35').
 * task-cover (m6): a 09:10→09:30 window on D2, strictly inside task-lote's D2
 *   gap → the Mailén cross-task cover (switch, not bache).
 * task-multi (m2): gaps on D1/D2 and a single row on D3 (no gap).
 */
async function seedFixture(): Promise<{ lote: string; cover: string; multi: string; m6: string; m2: string }> {
  await seedUser("u-alfa", "alfa", "Alfa")
  const m6 = await seedMember("u-alfa", "M6 Person")
  const m2 = await seedMember("u-alfa", "M2 Person")

  const lote = await insertTask("u-alfa", { title: "Planilla Lote" })
  await seedRows(lote.id, [
    { memberId: m6, date: D1, start: "09:00:00", end: "09:10:00", sortOrder: 1 },
    { memberId: m6, date: D1, start: "09:00:00", end: "09:40:00", sortOrder: 2 },
    { memberId: m6, date: D2, start: "09:00:00", end: "09:05:00", sortOrder: 1 },
    { memberId: m6, date: D2, start: "09:35:00", end: "09:40:00", sortOrder: 2 },
    { memberId: m6, date: D3, start: "10:00:00", end: "10:10:00", sortOrder: 1 },
    { memberId: m6, date: D3, start: "10:00:00", end: "10:45:00", sortOrder: 2 },
  ])

  const cover = await insertTask("u-alfa", { title: "Planilla Cover" })
  await seedRows(cover.id, [
    { memberId: m6, date: D2, start: "09:10:00", end: "09:30:00", sortOrder: 1 },
  ])

  const multi = await insertTask("u-alfa", { title: "Planilla Multi" })
  await seedRows(multi.id, [
    { memberId: m2, date: D1, start: "08:00:00", end: "08:05:00", sortOrder: 1 },
    { memberId: m2, date: D1, start: "08:35:00", end: "08:40:00", sortOrder: 2 },
    { memberId: m2, date: D2, start: "08:00:00", end: "08:10:00", sortOrder: 1 },
    { memberId: m2, date: D2, start: "08:00:00", end: "08:50:00", sortOrder: 2 },
    { memberId: m2, date: D3, start: "08:00:00", end: "08:05:00", sortOrder: 1 },
  ])

  return { lote: lote.id, cover: cover.id, multi: multi.id, m6, m2 }
}

describe("narrow projection — repo equivalence (multi-task, multi-date)", () => {
  it("single-task spans == wide rows projected, keeping sort_order on a same-start lote", async () => {
    const { lote } = await seedFixture()

    const wide = await listSheetRowsByDates(lote, DATES)
    const narrow = await listSheetRowSpansByDates(lote, DATES)
    assert.deepEqual(narrow, project(wide))
    // The lote is order-sensitive: sort_order 1 (short end) must come before 2.
    assert.deepEqual(
      narrow
        .filter((row) => row.date === D1)
        .map((row) => `${row.timestampStart}→${row.timestampEnd}`),
      [`${D1} 09:00:00→${D1} 09:10:00`, `${D1} 09:00:00→${D1} 09:40:00`],
    )
  })

  it("batch spans grouped per task == the per-task wide projection (order + values)", async () => {
    const { lote, cover, multi } = await seedFixture()
    const taskIds = [lote, cover, multi]

    const batch = await listSheetRowSpansByTaskIds(taskIds, DATES)
    const grouped = groupByTask(batch)
    // Every task lands in the batch, with the same row count as the wide read.
    // (`grouped` carries the extra `taskId`; compare only the 4 consumed fields.)
    for (const id of taskIds) {
      const wide = await listSheetRowsByDates(id, DATES)
      assert.deepEqual(project(grouped.get(id) ?? []), project(wide), `task ${id}`)
    }
    // No cross-task leakage: grouped keys are exactly the requested tasks.
    assert.deepEqual([...grouped.keys()].sort(), [...taskIds].sort())
  })

  it("batch ordered as (task_id, member_id, date, sort_order) preserves the per-task sequence", async () => {
    const { lote, cover, multi, m6, m2 } = await seedFixture()
    const batch = await listSheetRowSpansByTaskIds([lote, cover, multi], DATES)

    // Deterministic task blocks: task_id ASC groups each task's rows together.
    const taskOrder = [...new Set(batch.map((span) => span.taskId))]
    assert.deepEqual(taskOrder, [...taskOrder].sort(), "text blocks travel in task_id ASC order")
    for (const id of [lote, cover, multi]) {
      const runs = batch.filter((span) => span.taskId === id)
      const idx = batch.indexOf(runs[0]!)
      // Contiguous block: its positions are exactly idx..idx+len-1.
      assert.equal(batch.indexOf(runs[runs.length - 1]!), idx + runs.length - 1)
    }
    // Lote D1 rows travel in sort_order order (short finish before long finish).
    const loteD1 = batch.filter((span) => span.taskId === lote && span.date === D1)
    assert.deepEqual(loteD1.map((span) => span.timestampEnd), [`${D1} 09:10:00`, `${D1} 09:40:00`])
    assert.deepEqual([...new Set(batch.map((span) => span.memberId))].sort(), [m2, m6].sort())
  })

  it("empty inputs short-circuit without touching the DB", async () => {
    assert.deepEqual(await listSheetRowSpansByDates("task-x", []), [])
    assert.deepEqual(await listSheetRowSpansByTaskIds([], DATES), [])
    assert.deepEqual(await listSheetRowSpansByTaskIds(["task-x"], []), [])
  })
})

describe("narrow projection — overview semantic equivalence (gap windows, seconds, counts, coverage)", () => {
  function overview(rowsByTask: Map<string, TaskSheetRowSpan[]>, taskIds: { lote: string; cover: string; multi: string }, m6: string, m2: string): BacheCelulaGroup[] {
    return aggregateBachesOverview({
      tasks: [
        { id: taskIds.lote, title: "Planilla Lote", maxGapToleranceSeconds: 120 },
        { id: taskIds.cover, title: "Planilla Cover", maxGapToleranceSeconds: 120 },
        { id: taskIds.multi, title: "Planilla Multi", maxGapToleranceSeconds: 120 },
      ],
      members: [
        { id: m6, name: "M6 Person", displayName: "M6 Person", personId: null, celula: "Alfa" },
        { id: m2, name: "M2 Person", displayName: "M2 Person", personId: null, celula: "Alfa" },
      ],
      rowsByTask,
      busy: new Map(),
      scopeCelulas: ["Alfa"],
    })
  }

  it("batch-derived spans produce IDENTICAL overview output to wide-derived rows", async () => {
    const { lote, cover, multi, m6, m2 } = await seedFixture()
    const ids = { lote, cover, multi }

    // Narrow path: exactly what the optimized loader builds now.
    const narrowMap = groupByTask(await listSheetRowSpansByTaskIds([lote, cover, multi], DATES))
    // Wide path: the historical per-task read projected to the same 4 fields.
    const wideMap = new Map<string, TaskSheetRowSpan[]>()
    for (const id of [lote, cover, multi]) wideMap.set(id, project(await listSheetRowsByDates(id, DATES)))

    const narrowGroups = overview(narrowMap, ids, m6, m2)
    const wideGroups = overview(wideMap, ids, m6, m2)
    assert.deepEqual(narrowGroups, wideGroups)

    // Golden numbers of the same-start lote: D1 gap 09:10→09:40 = 1800 s.
    const personM6 = narrowGroups.flatMap((group) => group.persons).find((p) => p.key === `member:${m6}`)!
    const loteTask = personM6.tasks.find((t) => t.taskId === lote)!
    const d1 = loteTask.baches.filter((bache) => bache.date === D1)
    assert.deepEqual(
      d1.map((bache) => `${bache.from.slice(11)}→${bache.to.slice(11)} ${bache.seconds}`),
      [`09:00:00→09:40:00 2280`, `09:10:00→09:40:00 1800`],
    )
    assert.equal(loteTask.bacheCount, 5, "D1/D3 inter+intra y D2 remanente de 10′")
    // Mailén shape: el D2 09:05→09:35 pierde los 20′ de Planilla Cover → queda
    // 10′ de bache y el tramo real viaja como switch.
    assert.deepEqual(
      loteTask.switches.map((sw) => `${sw.from.length > 10 ? sw.from.slice(11) : sw.from}→${sw.to.length > 10 ? sw.to.slice(11) : sw.to}`),
      ["09:10→09:30"],
    )
    assert.deepEqual(loteTask.switches[0]!.coveredBy, ["Planilla Cover"])
    assert.equal(personM6.switchCount, 1)
    assert.equal(personM6.switchSeconds, 1200)
  })
})
