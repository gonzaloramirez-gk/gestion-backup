/**
 * Productividad: historial auditable (S7) y resumen por persona/día (S6).
 *
 * Pinned: the audit shows the same seconds the engine counts (17:35 ART clamp),
 * the close reason travels, the actor of a self-activation is the person while
 * allowlist changes keep the PM username, and the per-person/day summary only
 * contains days with declared time (no invented rows, no `member:` keys).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"

import { mutate } from "@/lib/db/query"
import { addProductivityMember, revokeProductivityMember } from "@/lib/db/repos/productivity-hours"
import {
  getPmProductivityHistory,
  getProductivitySummaryByPersonDay,
} from "@/lib/services/productivity-hours-history"
import { resetDb, testDb } from "./helpers/db"

const SEED_AT = new Date("2026-11-17T12:00:00.000Z")
const NOW = new Date("2026-11-18T20:50:00.000Z")

async function seedRoster(): Promise<void> {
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
    `INSERT INTO users (id, username, password_hash, role, celula, slack_email, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET celula = excluded.celula`,
    ["user-admin", "pm", "hash", "pm", null, null, SEED_AT.toISOString()],
  )
  await mutate(
    `INSERT INTO members (id, user_id, name, role, status, joined_at, checkin_freq_days, next_checkin_at, person_id)
     VALUES (?, ?, ?, '', 'active', ?, 30, ?, ?)`,
    ["member-g", "user-gonza", "Gonzalo Ramirez", SEED_AT.toISOString(), NOW.toISOString(), "person-g"],
  )
  await addProductivityMember({ email: "gonzalo@grupokelsoft.com", actorUserId: "user-admin", now: SEED_AT })
}

async function seedInterval(
  id: string,
  date: string,
  startedAt: string,
  endedAt: string | null,
  reason: string | null,
): Promise<void> {
  await mutate(
    `INSERT INTO productivity_hours
       (id, person_id, started_date, started_at, ended_at, closed_reason, source,
        created_by_user_id, created_at, updated_at, voided_at)
     VALUES (?, 'person-g', ?, ?, ?, ?, 'self', ?, ?, ?, NULL)`,
    [id, date, startedAt, endedAt, reason, `person:person-g`, startedAt, endedAt ?? startedAt],
  )
}

describe("productivity audit history (S7)", () => {
  beforeEach(async () => {
    await resetDb()
    await testDb()
  })

  it("lists activations and closures with duration, reason and actor", async () => {
    await seedRoster()
    await seedInterval("ph-1", "2026-11-17", "2026-11-17T20:00:00.000Z", "2026-11-17T20:30:00.000Z", "user")
    // 17:00 → 19:30 ART closed late: the audit must clamp at the 17:35 cutoff.
    await seedInterval("ph-late", "2026-11-18", "2026-11-18T20:00:00.000Z", "2026-11-18T22:30:00.000Z", "user")

    const history = await getPmProductivityHistory("2026-11-17", "2026-11-18", NOW)

    assert.equal(history.intervals.length, 2)
    assert.equal(history.intervals[0].id, "ph-late")
    assert.equal(history.intervals[0].seconds, 35 * 60)
    // El fin visible tambien se clampea al corte de las 17:35 ART: la fila
    // no puede decir 19:30 y mostrar 35 minutos.
    assert.equal(history.intervals[0].endedAt, "2026-11-18T20:35:00.000Z")
    assert.equal(history.intervals[0].effectiveEndedAt, "2026-11-18T20:35:00.000Z")
    assert.equal(history.intervals[0].closedReason, "user")
    assert.equal(history.intervals[0].actorName, "Gonzalo Ramirez")
    assert.equal(history.intervals[1].seconds, 30 * 60)
    assert.equal(history.totals.declaredSeconds, 65 * 60)
    assert.equal(history.totals.activations, 2)
  })

  it("counts an open interval up to now and flags expiry only past the cutoff", async () => {
    await seedRoster()
    await seedInterval("ph-open", "2026-11-18", "2026-11-18T20:00:00.000Z", null, null)

    const live = await getPmProductivityHistory("2026-11-18", "2026-11-18", new Date("2026-11-18T20:20:00.000Z"))
    assert.equal(live.intervals[0].open, true)
    assert.equal(live.intervals[0].expired, false)
    assert.equal(live.intervals[0].effectiveEndedAt, null)
    assert.equal(live.intervals[0].seconds, 20 * 60)

    const after = await getPmProductivityHistory("2026-11-18", "2026-11-18", new Date("2026-11-18T22:00:00.000Z"))
    assert.equal(after.intervals[0].open, true)
    assert.equal(after.intervals[0].expired, true)
    assert.equal(after.intervals[0].endedAt, null)
    assert.equal(after.intervals[0].effectiveEndedAt, "2026-11-18T20:35:00.000Z")
    assert.equal(after.intervals[0].seconds, 35 * 60)
  })

  it("records allowlist add and revoke with the acting PM", async () => {
    await seedRoster()
    await revokeProductivityMember({ email: "gonzalo@grupokelsoft.com", actorUserId: "user-admin", now: NOW })

    const history = await getPmProductivityHistory("2026-11-17", "2026-11-18", NOW)
    assert.deepEqual(
      history.members.map((event) => ({ action: event.action, actor: event.actorName })),
      [
        { action: "revoke", actor: "admin" },
        { action: "add", actor: "admin" },
      ],
    )
    assert.equal(history.members[0].personName, "Gonzalo Ramirez")
  })

  it("filtra el historial por célula", async () => {
    await seedRoster()
    await seedInterval("ph-cell", "2026-11-18", "2026-11-18T20:00:00.000Z", "2026-11-18T20:30:00.000Z", "user")

    const own = await getPmProductivityHistory("2026-11-18", "2026-11-18", NOW, "5")
    assert.equal(own.intervals.length, 1)

    const other = await getPmProductivityHistory("2026-11-18", "2026-11-18", NOW, "Otra")
    assert.equal(other.intervals.length, 0)
    assert.equal(other.members.length, 0)
  })
})

describe("productivity summary by person/day (S6)", () => {
  beforeEach(async () => {
    await resetDb()
    await testDb()
  })

  it("aggregates declared minutes per ART day and ignores member-only keys", async () => {
    await seedRoster()
    await seedInterval("ph-1", "2026-11-17", "2026-11-17T20:00:00.000Z", "2026-11-17T20:30:00.000Z", "user")
    await seedInterval("ph-2", "2026-11-17", "2026-11-17T20:10:00.000Z", "2026-11-17T20:25:00.000Z", "user")
    await seedInterval("ph-3", "2026-11-18", "2026-11-18T20:00:00.000Z", "2026-11-18T20:20:00.000Z", "user")

    const summary = await getProductivitySummaryByPersonDay(
      ["person-g", "member:member-x"],
      "2026-11-17",
      "2026-11-18",
      NOW,
    )

    assert.deepEqual(Object.keys(summary), ["person-g"])
    assert.equal(summary["person-g"].seconds, 65 * 60)
    assert.equal(summary["person-g"].activations, 3)
    assert.deepEqual(
      summary["person-g"].days.map((day) => ({ date: day.date, minutes: day.seconds / 60, ranges: day.ranges })),
      [
        { date: "2026-11-17", minutes: 45, ranges: ["17:00–17:30", "17:10–17:25"] },
        { date: "2026-11-18", minutes: 20, ranges: ["17:00–17:20"] },
      ],
    )
  })

  it("returns an empty map when nobody declared time", async () => {
    await seedRoster()
    const summary = await getProductivitySummaryByPersonDay(["person-g"], "2026-11-17", "2026-11-18", NOW)
    assert.deepEqual(summary, {})
  })
})
