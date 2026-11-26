/**
 * Cross-surface parity + direct-detector signal with a declared window (S3/S5).
 *
 * Pinned by the independent verification of T11: the same fixture (two platform
 * deliveries, one inter gap) must yield the same number on the range report, the
 * member dialog, the overview and the `supa-gaps` signal source, with and
 * without a declared productivity window.
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { resetDb, testDb } from "./helpers/db"
import { upsertInitiative } from "@/lib/db/repos/initiatives"
import { getCelulaRangeReport, getLiveCellStatus, getMemberDayTimeline } from "@/lib/services/seguimiento"
import { loadBachesOverview } from "@/lib/services/baches-overview"

const DAY = "2026-09-28"
const SCHEMA = "5d92f441-f9fd-48ec-b681-22b04b98cbf9"
const CELULA = "Celula 5"
const MEMBER_ID = "member-mailen"
const PERSON_ID = "mailen.sol.cabero"
const FULL_NAME = "Mailen"
const artIso = (h: number, m: number, s = 0) => new Date(Date.UTC(2026, 8, 28, h + 3, m, s)).toISOString()

let db: Client
beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seed(window: { sh: number; sm: number; eh: number; em: number } | null) {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, 'hash', 'supervisor', ?, ?)",
    args: ["user-sup", "sup", CELULA, new Date().toISOString()],
  })
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
    args: [PERSON_ID, PERSON_ID, FULL_NAME, new Date().toISOString()],
  })
  await db.execute({
    sql: "INSERT INTO members (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at) VALUES (?, 'user-sup', ?, ?, '', '#0a84ff', 'active', '2026-01-01', NULL, 30, NULL, '2026-01-01')",
    args: [MEMBER_ID, PERSON_ID, FULL_NAME],
  })
  await upsertInitiative({ schemaId: SCHEMA, name: "Search 1P Legacy" })
  const deliveries: Array<[number, string, string, number]> = [
    [901, "t1", artIso(9, 21, 40), 18],
    [902, "t2", artIso(10, 33, 58), 55],
  ]
  for (const [eventId, taskId, submittedAt, durationSeconds] of deliveries) {
    await db.execute({
      sql: "INSERT INTO initiative_deliveries (event_id, schema_id, task_id, rpc_username, rpc_full_name, submitted_at, art_date, duration_seconds, attempt_number) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)",
      args: [eventId, SCHEMA, taskId, PERSON_ID, FULL_NAME, submittedAt, DAY, durationSeconds],
    })
  }
  if (!window) return
  await db.execute({
    sql: "INSERT INTO productivity_hours (id, person_id, started_date, started_at, ended_at, closed_reason, source, created_by_user_id, created_at, updated_at, voided_at) VALUES ('ph-1', ?, ?, ?, ?, 'user', 'self', ?, ?, ?, NULL)",
    args: [
      PERSON_ID,
      DAY,
      artIso(window.sh, window.sm),
      artIso(window.eh, window.em),
      "person:" + PERSON_ID,
      artIso(window.sh, window.sm),
      artIso(window.eh, window.em),
    ],
  })
}

async function surfaces() {
  const range = await getCelulaRangeReport(CELULA, DAY, DAY, SCHEMA)
  const ranked = range.ranked.find((r) => r.stats.personId === PERSON_ID)!
  const rangeTimeline = range.days[0]!.timelines[ranked.key]!
  const dialog = await getMemberDayTimeline("user-sup", DAY, SCHEMA, MEMBER_ID)
  const overview = await loadBachesOverview(DAY, DAY, [CELULA])
  const task = overview
    .flatMap((g) => g.persons)
    .find((p) => p.key === PERSON_ID)
    ?.tasks.find((t) => t.taskId === "supabase:" + SCHEMA)
  return {
    baches: ranked.stats.baches,
    rangeGaps: rangeTimeline.gaps.reduce((s, g) => s + g.seconds, 0),
    rangePw: rangeTimeline.productivityWindows?.length ?? 0,
    dialogGaps: dialog.gaps.reduce((s, g) => s + g.seconds, 0),
    overviewNet: task?.netSeconds ?? 0,
  }
}

describe("productivity cross-surface parity (S5)", () => {
  it("control: the 1h11 gap is a bache everywhere", async () => {
    await seed(null)
    const s = await surfaces()
    assert.ok(Math.abs(s.baches - 4283) < 2, "range baches")
    assert.ok(Math.abs(s.rangeGaps - 4283) < 2, "range timeline")
    assert.ok(Math.abs(s.dialogGaps - 4283) < 2, "dialog timeline")
    assert.ok(Math.abs(s.overviewNet - 4283) < 2, "overview net")
  })

  it("partial window 09:30-10:40 leaves exactly 500 s on every surface", async () => {
    await seed({ sh: 9, sm: 30, eh: 10, em: 40 })
    const s = await surfaces()
    assert.equal(s.baches, 0, "below the 10-min floor")
    assert.ok(Math.abs(s.rangeGaps - 500) < 2, "range timeline")
    assert.ok(Math.abs(s.dialogGaps - 500) < 2, "dialog timeline")
    assert.ok(Math.abs(s.overviewNet - 500) < 2, "overview net")
    assert.equal(s.rangePw, 1, "declared category drawn")
  })

  it("full window suppresses the gap everywhere and the supa-gaps signal", async () => {
    await seed({ sh: 9, sm: 20, eh: 10, em: 40 })
    const s = await surfaces()
    assert.equal(s.baches, 0, "range baches")
    assert.equal(s.rangeGaps, 0, "range timeline")
    assert.equal(s.dialogGaps, 0, "dialog timeline")
    assert.equal(s.overviewNet, 0, "overview net")
    assert.equal(s.rangePw, 1, "declared category drawn")
    const live = await getLiveCellStatus(CELULA, DAY, Date.parse(artIso(12, 0)))
    const member = live.members.find((m) => m.memberId === MEMBER_ID)!
    assert.equal(member.hasRealGap, false, "supa-gaps signal source")
  })
})
