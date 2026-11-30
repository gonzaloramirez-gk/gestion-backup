/**
 * Switch orchestration + supervisor notifications (S1/S7/S10, L7).
 *
 * Pinned here: only an allowlisted person can turn the mode on, both edges write
 * an in-app notification to the cell supervisor (and the PM role), the unique key
 * distinguishes "started" from "ended", and a person outside the list is refused
 * server-side with zero writes.
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"

import { mutate, query } from "@/lib/db/query"
import { addProductivityMember } from "@/lib/db/repos/productivity-hours"
import {
  activateProductivityHours,
  deactivateProductivityHours,
  getProductivitySwitchState,
} from "@/lib/services/productivity-hours"
import { resetDb, testDb } from "./helpers/db"

const NOW = new Date("2026-11-18T20:00:00.000Z") // 17:00 ART
const LATER = new Date("2026-11-18T20:30:00.000Z") // 17:30 ART

async function seedWorld(): Promise<void> {
  await mutate(
    `INSERT INTO users (id, username, password_hash, role, celula, slack_email, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET role = excluded.role, celula = excluded.celula, slack_email = excluded.slack_email`,
    ["user-gonza", "gonza", "hash", "supervisor", "5", "gonza@example.com", NOW.toISOString()],
  )
  await mutate(
    `INSERT INTO people (id, canonical_name, display_name, created_at, google_email)
     VALUES (?, ?, ?, ?, ?)`,
    ["person-g", "gonzalo.ramirez", "Gonzalo Ramirez", NOW.toISOString(), "gonzalo@grupokelsoft.com"],
  )
  await mutate(
    `INSERT INTO members (id, user_id, name, role, status, joined_at, checkin_freq_days, next_checkin_at, person_id)
     VALUES (?, ?, ?, '', 'active', ?, 30, ?, ?)`,
    ["member-g", "user-gonza", "Gonzalo Ramirez", NOW.toISOString(), LATER.toISOString(), "person-g"],
  )
  await addProductivityMember({
    email: "gonzalo@grupokelsoft.com",
    actorUserId: "user-admin",
    now: NOW,
  })
}

async function notificationRows(): Promise<Array<{ unique_key: string; metadata: string }>> {
  return query<{ unique_key: string; metadata: string }>(
    "SELECT unique_key, metadata FROM notifications WHERE type = 'productivity-hours' ORDER BY created_at",
  )
}

describe("productivity hours switch", () => {
  beforeEach(async () => {
    await resetDb()
    await testDb()
  })

  it("reports the allowlist and no active interval before activation", async () => {
    await seedWorld()
    const state = await getProductivitySwitchState("person-g", NOW)
    assert.equal(state.enabled, true)
    assert.equal(state.active, false)
    assert.equal(state.startedAt, null)
    assert.equal(state.todaySeconds, 0)
  })

  it("activates, notifies started, and reflects the open interval", async () => {
    await seedWorld()
    const activated = await activateProductivityHours("person-g", NOW)
    assert.equal(activated.ok, true)

    const state = await getProductivitySwitchState("person-g", LATER)
    assert.equal(state.active, true)
    assert.equal(state.startedAt, NOW.toISOString())
    assert.equal(state.todaySeconds, 30 * 60)

    const rows = await notificationRows()
    assert.equal(rows.length, 2) // supervisor + pm role
    assert.ok(rows.every((row) => row.unique_key.includes(":started:")))
    assert.ok(rows.every((row) => row.metadata.includes('"event":"started"')))
  })

  it("deactivates, notifies ended with duration, and closes the interval", async () => {
    await seedWorld()
    await activateProductivityHours("person-g", NOW)
    const deactivated = await deactivateProductivityHours("person-g", LATER)
    assert.equal(deactivated.ok, true)

    const state = await getProductivitySwitchState("person-g", LATER)
    assert.equal(state.active, false)
    assert.equal(state.startedAt, null)

    const rows = await notificationRows()
    assert.equal(rows.length, 4) // 2 started + 2 ended
    const ended = rows.filter((row) => row.unique_key.includes(":ended:"))
    assert.equal(ended.length, 2)
    assert.ok(ended.every((row) => row.metadata.includes('"minutes":30')))
  })

  it("is idempotent: a second activation does not notify again", async () => {
    await seedWorld()
    await activateProductivityHours("person-g", NOW)
    await activateProductivityHours("person-g", LATER)
    assert.equal((await notificationRows()).length, 2)
  })

  it("refuses activation at or after the 17:35 cutoff", async () => {
    await seedWorld()
    const result = await activateProductivityHours("person-g", new Date("2026-11-18T20:35:00.000Z")) // 17:35 ART
    assert.equal(result.ok, false)
    assert.match(result.ok ? "" : result.error, /17:35/)
  })

  it("does not report an open interval past the cutoff as active", async () => {
    await seedWorld()
    await activateProductivityHours("person-g", NOW) // 17:00 ART
    const late = await getProductivitySwitchState("person-g", new Date("2026-11-18T22:00:00.000Z")) // 19:00 ART
    assert.equal(late.active, false)
    assert.equal(late.available, false)
    assert.equal(late.todaySeconds, 35 * 60) // 17:00 → 17:35, no evening minutes
  })

  it("refuses a person outside the list without writing anything", async () => {
    await seedWorld()
    await mutate(
      `INSERT INTO people (id, canonical_name, display_name, created_at, google_email)
       VALUES (?, ?, ?, ?, ?)`,
      ["person-x", "otro", "Otro", NOW.toISOString(), "otro@grupokelsoft.com"],
    )
    const result = await activateProductivityHours("person-x", NOW)
    assert.equal(result.ok, false)
    assert.equal((await notificationRows()).length, 0)
    const state = await getProductivitySwitchState("person-x", NOW)
    assert.equal(state.enabled, false)
  })

  it("still notifies the PM when the person has no member row (S15)", async () => {
    // Persona en la lista que todavía no está vinculada a ningún member: no hay
    // célula ni supervisor que resolver. Antes del fix, el aviso salía con cero
    // destinatarios y el PM nunca se enteraba.
    await mutate(
      `INSERT INTO people (id, canonical_name, display_name, created_at, google_email)
       VALUES (?, ?, ?, ?, ?)`,
      ["person-z", "sin.member", "Sin Member", NOW.toISOString(), "sin.member@grupokelsoft.com"],
    )
    await addProductivityMember({ email: "sin.member@grupokelsoft.com", actorUserId: "user-admin", now: NOW })

    assert.equal((await activateProductivityHours("person-z", NOW)).ok, true)
    const rows = await notificationRows()
    const keys = rows.map((row) => row.unique_key)
    assert.equal(rows.length, 1, `one in-app notice, not zero — got ${JSON.stringify(keys)}`)
    assert.match(rows[0].unique_key, /:role:pm$/, "the PM is always a target")
  })
})
