/**
 * Productivity hours repository (libsql path) — the behavioral contract the
 * Drizzle mirror must copy.
 *
 * Pinned here: email-based allowlist with person resolution, one ACTIVE row per
 * email, one OPEN interval per person, idempotent open/close, revoke closing the
 * open interval, and the ART day-end rule (an interval never crosses midnight).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"

import { mutate } from "@/lib/db/query"
import { endOfProductivityDayIso } from "@/lib/domain/productivity-hours"
import {
  addProductivityMember,
  closeProductivityInterval,
  closeStaleProductivityIntervals,
  findOpenProductivityInterval,
  isProductivityMember,
  listOpenProductivityIntervals,
  listProductivityIntervalsByDateRange,
  listProductivityMembers,
  openProductivityInterval,
  revokeProductivityMember,
} from "@/lib/db/repos/productivity-hours"
import { resetDb, testDb } from "./helpers/db"

beforeEach(async () => {
  await resetDb()
  await testDb()
})

const NOW = new Date("2026-11-18T20:00:00.000Z") // 17:00 ART
const LATER = new Date("2026-11-18T20:30:00.000Z") // 17:30 ART
const NEXT_DAY = new Date("2026-11-19T13:00:00.000Z") // 10:00 ART

async function seedPerson(id: string, email: string): Promise<void> {
  await mutate(
    `INSERT INTO people (id, canonical_name, display_name, created_at, google_email)
     VALUES (?, ?, ?, ?, ?)`,
    [id, id, id, NOW.toISOString(), email],
  )
}

describe("productivity hours repo — allowlist", () => {
  it("adds by corporate email and resolves the person when it exists", async () => {
    await seedPerson("person-gonza", "gonzalo@grupokelsoft.com")
    const member = await addProductivityMember({
      email: " GonZalo@GrupoKelsoft.com ",
      actorUserId: "user-admin",
      now: NOW,
    })
    assert.equal(member.email, "gonzalo@grupokelsoft.com")
    assert.equal(member.personId, "person-gonza")
    assert.equal(member.active, true)
    assert.equal(await isProductivityMember({ personId: "person-gonza" }), true)
    assert.equal(await isProductivityMember({ email: "gonzalo@grupokelsoft.com" }), true)
    assert.equal(await isProductivityMember({ personId: "someone-else" }), false)
  })

  it("is idempotent for an already active email", async () => {
    const first = await addProductivityMember({ email: "a@b.com", actorUserId: "user-admin", now: NOW })
    const second = await addProductivityMember({ email: "A@B.COM", actorUserId: "user-admin", now: LATER })
    assert.equal(second.id, first.id)
    assert.equal((await listProductivityMembers()).length, 1)
  })

  it("rejects a malformed email without writing", async () => {
    await assert.rejects(
      addProductivityMember({ email: "no-es-email", actorUserId: "user-admin", now: NOW }),
      /Email corporativo inválido/,
    )
    assert.deepEqual(await listProductivityMembers(), [])
  })

  it("revokes without deleting and allows a later re-add as a new row", async () => {
    const member = await addProductivityMember({ email: "a@b.com", actorUserId: "user-admin", now: NOW })
    await revokeProductivityMember({ id: member.id, actorUserId: "user-admin", now: LATER })
    assert.equal(await isProductivityMember({ email: "a@b.com" }), false)
    const active = await listProductivityMembers()
    assert.equal(active.length, 0)
    const history = await listProductivityMembers(true)
    assert.equal(history.length, 1)
    assert.ok(history[0].revokedAt)

    const again = await addProductivityMember({ email: "a@b.com", actorUserId: "user-admin", now: LATER })
    assert.notEqual(again.id, member.id)
    assert.equal((await listProductivityMembers(true)).length, 2)
  })
})

describe("productivity hours repo — intervals", () => {
  it("opens once per person (idempotent) and closes once", async () => {
    const first = await openProductivityInterval({ personId: "person-x", actorUserId: "user-gonza", now: NOW })
    assert.equal(first.created, true)
    assert.equal(first.interval.startedDate, "2026-11-18")

    const again = await openProductivityInterval({ personId: "person-x", actorUserId: "user-gonza", now: LATER })
    assert.equal(again.created, false)
    assert.equal(again.interval.id, first.interval.id)

    const closed = await closeProductivityInterval({
      personId: "person-x",
      actorUserId: "user-gonza",
      reason: "user",
      now: LATER,
    })
    assert.ok(closed)
    assert.equal(closed.closedReason, "user")
    assert.equal(closed.endedAt, LATER.toISOString())
    assert.equal(await findOpenProductivityInterval("person-x"), null)
    assert.equal(
      await closeProductivityInterval({ personId: "person-x", actorUserId: "user-gonza", reason: "user" }),
      null,
    )

    const reopened = await openProductivityInterval({ personId: "person-x", actorUserId: "user-gonza", now: LATER })
    assert.equal(reopened.created, true)
    assert.notEqual(reopened.interval.id, first.interval.id)
  })

  it("closes the open interval when the PM revokes the membership", async () => {
    await seedPerson("person-a", "a@b.com")
    await addProductivityMember({ email: "a@b.com", actorUserId: "user-admin", now: NOW })
    const opened = await openProductivityInterval({ personId: "person-a", actorUserId: "user-gonza", now: NOW })
    const result = await revokeProductivityMember({ email: "a@b.com", actorUserId: "user-admin", now: LATER })
    assert.ok(result.closedInterval)
    assert.equal(result.closedInterval.closedReason, "revoked")
    assert.equal(result.closedInterval.endedAt, LATER.toISOString())
    assert.equal(await findOpenProductivityInterval(opened.interval.personId), null)
  })

  it("filters by ART date range and lists only open intervals", async () => {
    await openProductivityInterval({ personId: "p1", actorUserId: "u", now: NOW })
    await openProductivityInterval({ personId: "p2", actorUserId: "u", now: NEXT_DAY })
    const today = await listProductivityIntervalsByDateRange("2026-11-18", "2026-11-18")
    assert.equal(today.length, 1)
    assert.equal(today[0].personId, "p1")
    const both = await listProductivityIntervalsByDateRange("2026-11-18", "2026-11-19")
    assert.equal(both.length, 2)
    assert.equal((await listOpenProductivityIntervals()).length, 2)
  })

  it("closes a leftover open interval from a previous day and opens today's", async () => {
    const day1 = await openProductivityInterval({ personId: "p-left", actorUserId: "u", now: NOW })
    assert.equal(day1.interval.startedDate, "2026-11-18")

    const day2 = await openProductivityInterval({ personId: "p-left", actorUserId: "u", now: NEXT_DAY })
    assert.equal(day2.created, true)
    assert.notEqual(day2.interval.id, day1.interval.id)
    assert.equal(day2.interval.startedDate, "2026-11-19")

    const all = await listProductivityIntervalsByDateRange("2026-11-18", "2026-11-19")
    assert.equal(all.length, 2)
    const stale = all.find((interval) => interval.id === day1.interval.id)
    assert.ok(stale)
    assert.equal(stale.closedReason, "auto_stale")
    assert.equal(stale.endedAt, "2026-11-18T20:35:00.000Z")
    assert.equal((await listOpenProductivityIntervals()).length, 1)
  })

  it("closes yesterday's open interval at 17:35 ART with auto_stale", async () => {
    await mutate(
      `INSERT INTO productivity_hours
         (id, person_id, started_date, started_at, ended_at, closed_reason, source,
          created_by_user_id, created_at, updated_at, voided_at)
       VALUES (?, ?, ?, ?, NULL, NULL, 'self', ?, ?, ?, NULL)`,
      ["ph-old", "p-old", "2026-11-17", "2026-11-17T20:00:00.000Z", "u", "2026-11-17T20:00:00.000Z", "2026-11-17T20:00:00.000Z"],
    )
    const closed = await closeStaleProductivityIntervals("2026-11-18")
    assert.equal(closed.length, 1)
    assert.equal(closed[0].closedReason, "auto_stale")
    assert.equal(closed[0].endedAt, "2026-11-17T20:35:00.000Z")
    assert.equal((await listOpenProductivityIntervals()).length, 0)
  })
})

describe("productivity cutoff", () => {
  it("is 20:35 UTC of the same day (17:35 ART, no DST)", () => {
    assert.equal(endOfProductivityDayIso("2026-11-18"), "2026-11-18T20:35:00.000Z")
    assert.equal(endOfProductivityDayIso("2026-12-31"), "2026-12-31T20:35:00.000Z")
  })
})

