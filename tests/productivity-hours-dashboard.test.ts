/**
 * PM productivity dashboard (S13) — aggregation contract.
 *
 * Pinned: totals count only the requested range, per-day buckets include empty
 * days, per-cell minutes group by the member's cell, and the per-person row
 * carries activations + declared time + current state.
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"

import { mutate } from "@/lib/db/query"
import { addProductivityMember } from "@/lib/db/repos/productivity-hours"
import { getPmProductivityDashboard } from "@/lib/services/productivity-hours-dashboard"
import { resetDb, testDb } from "./helpers/db"

const SEED_AT = new Date("2026-11-17T12:00:00.000Z")
const NOW = new Date("2026-11-18T20:50:00.000Z")

async function seedPersonAndMember(): Promise<void> {
  await mutate(
    `INSERT INTO people (id, canonical_name, display_name, created_at, google_email)
     VALUES (?, ?, ?, ?, ?)`,
    ["person-g", "gonzalo.ramirez", "Gonzalo Ramirez", SEED_AT.toISOString(), "gonzalo@grupokelsoft.com"],
  )
  await mutate(
    `INSERT INTO users (id, username, password_hash, role, celula, slack_email, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET celula = excluded.celula`,
    ["user-gonza", "gonza", "hash", "supervisor", "5", null, SEED_AT.toISOString()],
  )
  await mutate(
    `INSERT INTO members (id, user_id, name, role, status, joined_at, checkin_freq_days, next_checkin_at, person_id)
     VALUES (?, ?, ?, '', 'active', ?, 30, ?, ?)`,
    ["member-g", "user-gonza", "Gonzalo Ramirez", SEED_AT.toISOString(), NOW.toISOString(), "person-g"],
  )
  await addProductivityMember({ email: "gonzalo@grupokelsoft.com", actorUserId: "user-admin", now: SEED_AT })
}

async function seedInterval(id: string, date: string, startedAt: string, endedAt: string): Promise<void> {
  await mutate(
    `INSERT INTO productivity_hours
       (id, person_id, started_date, started_at, ended_at, closed_reason, source,
        created_by_user_id, created_at, updated_at, voided_at)
     VALUES (?, 'person-g', ?, ?, ?, 'user', 'self', 'person:person-g', ?, ?, NULL)`,
    [id, date, startedAt, endedAt, startedAt, endedAt],
  )
}

describe("PM productivity dashboard", () => {
  beforeEach(async () => {
    await resetDb()
    await testDb()
  })

  it("aggregates totals, days, cells and per-person rows", async () => {
    await seedPersonAndMember()
    await seedInterval("ph-1", "2026-11-17", "2026-11-17T20:00:00.000Z", "2026-11-17T20:30:00.000Z")
    await seedInterval("ph-2", "2026-11-18", "2026-11-18T20:00:00.000Z", "2026-11-18T20:20:00.000Z")

    const data = await getPmProductivityDashboard("2026-11-17", "2026-11-18", NOW)

    assert.equal(data.totals.enabled, 1)
    assert.equal(data.totals.activeNow, 0)
    assert.equal(data.totals.activations, 2)
    assert.equal(data.totals.declaredSeconds, 50 * 60)
    assert.equal(data.totals.avgSeconds, 25 * 60)
    assert.equal(data.totals.adopters, 1)

    assert.deepEqual(data.perDay, [
      { label: "17", value: 30 },
      { label: "18", value: 20 },
    ])
    assert.deepEqual(data.perCelula, [{ label: "Célula 5", value: 50 }])
    assert.equal(data.totals.todaySeconds, 20 * 60)
    assert.equal(data.people.length, 1)
    assert.equal(data.people[0].name, "Gonzalo Ramirez")
    assert.equal(data.people[0].celula, "5")
    assert.equal(data.people[0].activations, 2)
    assert.equal(data.people[0].declaredSeconds, 50 * 60)
    assert.equal(data.people[0].active, false)
    assert.equal(data.people[0].days.length, 2)
    assert.equal(data.people[0].days[0].blocks.length, 1)
    assert.equal(data.people[0].days[0].blocks[0].label, "17:00–17:30")
    assert.ok(Math.abs(data.people[0].days[0].blocks[0].leftPct - 70.8333) < 0.01)
    assert.equal(data.startHours.length, 1)
    assert.equal(data.recent.length, 2)
    assert.equal(data.recent[0].id, "ph-2")
  })

  it("clamps a legacy closed interval to the 17:35 cutoff", async () => {
    await seedPersonAndMember()
    // 17:00 → 19:00 ART closed at 22:00Z: the mode ended at the 17:35 cutoff.
    await seedInterval("ph-late", "2026-11-18", "2026-11-18T20:00:00.000Z", "2026-11-18T22:00:00.000Z")
    const data = await getPmProductivityDashboard(
      "2026-11-18",
      "2026-11-18",
      new Date("2026-11-18T23:00:00.000Z"),
    )
    assert.equal(data.totals.declaredSeconds, 35 * 60)
    const block = data.people[0].days[0].blocks[0]
    assert.equal(block.label, "17:00–17:35")
    assert.equal(block.seconds, 35 * 60)
  })

  it("counts an open interval up to now and marks the person active", async () => {
    await seedPersonAndMember()
    await mutate(
      `INSERT INTO productivity_hours
         (id, person_id, started_date, started_at, ended_at, closed_reason, source,
          created_by_user_id, created_at, updated_at, voided_at)
       VALUES ('ph-open', 'person-g', '2026-11-18', '2026-11-18T20:00:00.000Z', NULL, NULL, 'self',
               'person:person-g', '2026-11-18T20:00:00.000Z', '2026-11-18T20:00:00.000Z', NULL)`,
    )
    const data = await getPmProductivityDashboard(
      "2026-11-18",
      "2026-11-18",
      new Date("2026-11-18T20:20:00.000Z"),
    )
    assert.equal(data.totals.activeNow, 1)
    assert.equal(data.people[0].active, true)
    assert.equal(data.totals.declaredSeconds, 20 * 60)
  })

  it("an expired open interval paints the 17:35 cutoff, not 'ahora'", async () => {
    await seedPersonAndMember()
    await mutate(
      `INSERT INTO productivity_hours
         (id, person_id, started_date, started_at, ended_at, closed_reason, source,
          created_by_user_id, created_at, updated_at, voided_at)
       VALUES ('ph-open-late', 'person-g', '2026-11-18', '2026-11-18T20:30:00.000Z', NULL, NULL, 'self',
               'person:person-g', '2026-11-18T20:30:00.000Z', '2026-11-18T20:30:00.000Z', NULL)`,
    )
    const data = await getPmProductivityDashboard(
      "2026-11-18",
      "2026-11-18",
      new Date("2026-11-18T22:00:00.000Z"),
    )
    const block = data.people[0].days[0].blocks[0]
    assert.equal(block.label, "17:30–17:35")
    assert.equal(block.seconds, 5 * 60)
    assert.equal(block.open, false)
    assert.equal(data.people[0].active, false)
  })

  it("filtra por célula: el supervisor ve solo su gente", async () => {
    await seedPersonAndMember()
    await seedInterval(
      "ph-cell",
      "2026-11-18",
      "2026-11-18T20:00:00.000Z",
      "2026-11-18T20:30:00.000Z",
    )

    const own = await getPmProductivityDashboard("2026-11-18", "2026-11-18", NOW, "5")
    assert.equal(own.totals.enabled, 1)
    assert.equal(own.totals.activations, 1)
    assert.equal(own.people.length, 1)
    assert.equal(own.people[0].celula, "5")

    const other = await getPmProductivityDashboard("2026-11-18", "2026-11-18", NOW, "Otra")
    assert.equal(other.totals.enabled, 0)
    assert.equal(other.totals.activations, 0)
    assert.deepEqual(other.people, [])
  })
})

