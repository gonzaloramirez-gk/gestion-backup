/**
 * Phase 3 (PR3) — timeline split + counts + stale predicate
 * (spec baches-partial-justify 2026-09-21).
 *
 * - Split paint: `gapPaintState` ratio + `gapSplitPct` blue width (40% blue
 *   on 20/50, no third solid color — blue stays "justified").
 * - Net clamp: wall 60 − 10 lunch overlap = 50 max.
 * - Counts: `justifiedCount` counts FULLY-justified windows only; partials go
 *   to `partialCount` (pure helper + temp-DB integration).
 * - Stale: `findStaleJustifications` flags ONLY over-net rows (stored > net)
 *   or stacked keys with SUM > net — every legitimate partial passes clean.
 *
 * Offline: node:test, pure + temp-file libsql DBs (tests/helpers/db).
 * Never touches data/tracker.db (prod).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { netMinutesOfWindowHM } from "@/lib/domain/baches"
import {
  buildJustifiedMinutesMap,
  gapPaintState,
  gapSplitPct,
  justifiedGapViewKey,
} from "@/lib/domain/gap-justification-keys"
import {
  findStaleJustifications,
  staleStackKeyOf,
  type StaleJustificationRow,
} from "@/lib/domain/stale-justifications"
import {
  getSupervisorBachesOverview,
  isBacheFullyJustified,
} from "@/lib/services/baches-overview"
import { createJustification } from "@/lib/db/repos/gap-justifications"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows } from "@/lib/db/repos/task-sheets"
import { resetDb, testDb } from "./helpers/db"

describe("split paint — ratio justified/net, blue stays justified", () => {
  it("partial 20/50 → 40% blue, 60% severity (no third color)", () => {
    assert.equal(gapPaintState(20, 50), "partial")
    assert.equal(gapSplitPct(20, 50), 40)
  })

  it("split 40/60 → partial, 67% blue", () => {
    assert.equal(gapPaintState(40, 60), "partial")
    assert.equal(gapSplitPct(40, 60), 67)
  })

  it("full 50/50 → 100% blue; empty → 0%", () => {
    assert.equal(gapPaintState(50, 50), "full")
    assert.equal(gapSplitPct(50, 50), 100)
    assert.equal(gapPaintState(0, 50), "none")
    assert.equal(gapSplitPct(0, 50), 0)
  })

  it("over-stored clamps to full (never >100% blue)", () => {
    assert.equal(gapPaintState(70, 50), "full")
    assert.equal(gapSplitPct(70, 50), 100)
  })

  it("minutes map SUMS stacked partials per view key (20+20=40)", () => {
    const rows = [
      { date: "2026-09-08", from: "10:06", to: "10:56", minutes: 20 },
      { date: "2026-09-08", from: "2026-09-08 10:06:00", to: "2026-09-08 10:56:00", minutes: 20 },
    ]
    const map = buildJustifiedMinutesMap(rows)
    const key = justifiedGapViewKey("2026-09-08", "10:06", "10:56")
    assert.equal(map.get(key), 40)
    // ISO vs HH:MM normalize to the SAME key (no silent mismatch).
    assert.equal(map.size, 1)
    assert.equal(gapPaintState(map.get(key) ?? 0, 50), "partial")
    assert.equal(gapSplitPct(map.get(key) ?? 0, 50), 80)
  })

  it("net clamp: wall 60 − 10 lunch overlap = 50 max", () => {
    // 13:55→14:55 crosses lunch grace 12:55–14:05 by 10'.
    assert.equal(netMinutesOfWindowHM("13:55", "14:55"), 50)
  })
})

describe("counts — justifiedCount is full-only, partials go to partialCount", () => {
  it("isBacheFullyJustified: full/partial/unjustified/legacy", () => {
    assert.equal(isBacheFullyJustified({ seconds: 1500, justified: true, justifiedSeconds: 1500 }), true)
    assert.equal(isBacheFullyJustified({ seconds: 1500, justified: true, justifiedSeconds: 600 }), false)
    assert.equal(isBacheFullyJustified({ seconds: 1500, justified: false }), false)
    // Legacy rows without justifiedSeconds keep the boolean fallback (full).
    assert.equal(isBacheFullyJustified({ seconds: 1500, justified: true }), true)
  })
})

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string, celula: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
    args: [id, username, "hash", celula, new Date().toISOString()],
  })
}

const MONDAY = "2026-08-24"
const SUNDAY = "2026-08-30"
const TUESDAY = "2026-08-25"

async function seedGap25(taskTitle = "Planilla A"): Promise<{ taskId: string; memberId: string }> {
  await seedUser("u-alfa", "alfa", "Alfa")
  const ana = await insertMember("u-alfa", {
    name: "Ana Perez",
    role: "",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt: "2026-01-01",
  })
  const task = await insertTask("u-alfa", { title: taskTitle })
  await insertSheetRows(
    task.id,
    [
      { memberId: ana.id, date: TUESDAY, start: "09:00:00", end: "09:05:00", sortOrder: 1 },
      { memberId: ana.id, date: TUESDAY, start: "09:30:00", end: "09:32:00", sortOrder: 2 },
    ].map((row) => ({
      memberId: row.memberId,
      date: row.date,
      result: "done",
      timestampStart: `${row.date} ${row.start}`,
      timestampEnd: `${row.date} ${row.end}`,
      elapsedSeconds: 60,
      sortOrder: row.sortOrder,
    })),
  )
  return { taskId: task.id, memberId: ana.id }
}

describe("counts — overview integration (temp DB)", () => {
  it("partial 10/25 → justifiedCount 0, partialCount 1, net 15'", async () => {
    const { taskId, memberId } = await seedGap25()
    await createJustification({
      taskId,
      memberId,
      gapDate: TUESDAY,
      windowFrom: "09:05",
      windowTo: "09:30",
      minutes: 10,
      motive: "Parcial 10 de 25",
      authorUserId: "u-alfa",
    })

    const after = await getSupervisorBachesOverview("u-alfa", MONDAY, SUNDAY)
    const [person] = after.groups[0].persons
    assert.equal(person.justifiedSeconds, 10 * 60)
    assert.equal(person.netSeconds, 15 * 60)
    // Full-only: the partial does NOT count as justified.
    assert.equal(person.justifiedCount, 0)
    assert.equal(person.partialCount, 1)
    assert.equal(person.netCount, 1)
    assert.equal(after.groups[0].justifiedCount, 0)
    assert.equal(after.groups[0].partialCount, 1)
    const [bache] = person.tasks[0].baches
    assert.equal(bache.justified, true)
    assert.equal(bache.justifiedSeconds, 10 * 60)
  })

  it("full 25/25 → justifiedCount 1, partialCount 0, net 0", async () => {
    const { taskId, memberId } = await seedGap25()
    await createJustification({
      taskId,
      memberId,
      gapDate: TUESDAY,
      windowFrom: "09:05",
      windowTo: "09:30",
      minutes: 25,
      motive: "Full cover",
      authorUserId: "u-alfa",
    })

    const after = await getSupervisorBachesOverview("u-alfa", MONDAY, SUNDAY)
    const [person] = after.groups[0].persons
    assert.equal(person.justifiedSeconds, 25 * 60)
    assert.equal(person.netSeconds, 0)
    assert.equal(person.justifiedCount, 1)
    assert.equal(person.partialCount, 0)
    assert.equal(person.netCount, 0)
  })
})

let staleSeq = 0

function staleRow(
  overrides: Partial<StaleJustificationRow> & { minutes: number; window_from: string; window_to: string },
): StaleJustificationRow {
  staleSeq += 1
  return {
    id: `stale-${staleSeq}`,
    task_id: "task-a",
    member_id: "member-juan",
    person_id: null,
    gap_date: "2026-09-08",
    status: "active",
    ...overrides,
  }
}

describe("stale predicate — flags over-net only, legit partials pass", () => {
  it("legitimate partial 20/50 passes clean (no false positive)", () => {
    const findings = findStaleJustifications([staleRow({ minutes: 20, window_from: "10:00", window_to: "10:50" })])
    assert.deepEqual(findings, [])
  })

  it("full 50/50 passes clean", () => {
    const findings = findStaleJustifications([staleRow({ minutes: 50, window_from: "10:00", window_to: "10:50" })])
    assert.deepEqual(findings, [])
  })

  it("stacked partials within net pass clean (20+30/60)", () => {
    const rows = [
      staleRow({ id: "s-a", minutes: 20, window_from: "10:00", window_to: "11:00" }),
      staleRow({ id: "s-b", minutes: 30, window_from: "10:00", window_to: "11:00" }),
    ]
    assert.deepEqual(findStaleJustifications(rows), [])
  })

  it("single over-net row flags with stored/net/stacked", () => {
    const findings = findStaleJustifications([staleRow({ minutes: 61, window_from: "10:00", window_to: "11:00" })])
    assert.equal(findings.length, 1)
    assert.equal(findings[0].reason, "over-net")
    assert.equal(findings[0].netMinutes, 60)
    assert.equal(findings[0].stackedMinutes, 61)
  })

  it("stacked SUM over net flags every row of the key (20+50/60)", () => {
    const rows = [
      staleRow({ id: "s-a", minutes: 20, window_from: "10:00", window_to: "11:00" }),
      staleRow({ id: "s-b", minutes: 50, window_from: "10:00", window_to: "11:00" }),
    ]
    const findings = findStaleJustifications(rows)
    assert.equal(findings.length, 2)
    for (const finding of findings) {
      assert.equal(finding.reason, "stack-over-net")
      assert.equal(finding.netMinutes, 60)
      assert.equal(finding.stackedMinutes, 70)
    }
  })

  it("same window, different owners do NOT stack (no false positive)", () => {
    const rows = [
      staleRow({ id: "s-a", member_id: "member-juan", minutes: 40, window_from: "10:00", window_to: "11:00" }),
      staleRow({ id: "s-b", member_id: "member-ana", minutes: 40, window_from: "10:00", window_to: "11:00" }),
    ]
    assert.notEqual(staleStackKeyOf(rows[0]), staleStackKeyOf(rows[1]))
    assert.deepEqual(findStaleJustifications(rows), [])
  })

  it("Supabase rows stack by person_id when member_id is empty", () => {
    const rows = [
      staleRow({ id: "s-a", task_id: "supabase:s1", member_id: "", person_id: "juan.perez", minutes: 40, window_from: "10:00", window_to: "11:00" }),
      staleRow({ id: "s-b", task_id: "supabase:s1", member_id: "", person_id: "juan.perez", minutes: 40, window_from: "10:00", window_to: "11:00" }),
    ]
    assert.equal(staleStackKeyOf(rows[0]), staleStackKeyOf(rows[1]))
    const findings = findStaleJustifications(rows)
    assert.equal(findings.length, 2)
    assert.equal(findings[0].reason, "stack-over-net")
  })
})
