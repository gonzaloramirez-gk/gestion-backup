/**
 * Verifier probes for the T11 independent verification: union subtraction,
 * positional arguments after the merge with `kelsoft/main`, the 17:35 cutoff and
 * server-side revalidation.
 *
 * The positional case is the regression guard for the merge: `coverage` is the
 * 4th argument (main's contract) and `productivity` the 5th (this feature), so a
 * swap would silently stop suppressing excess.
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"

import { mutate, query } from "@/lib/db/query"
import {
  addProductivityMember,
  closeProductivityInterval,
  isProductivityMember,
  openProductivityInterval,
  revokeProductivityMember,
} from "@/lib/db/repos/productivity-hours"
import { activateProductivityHours, getProductivitySwitchState } from "@/lib/services/productivity-hours"
import { buildNetGaps } from "@/lib/domain/seguimiento"
import { platformDayExcessGapRanges } from "@/lib/domain/delivery-daily"
import { endOfProductivityDayIso } from "@/lib/domain/productivity-hours"
import { resetDb, testDb } from "./helpers/db"

const at = (hhmm: string) => Date.parse("2026-11-18T" + hhmm + ":00.000-03:00")
const BASE = at("14:00")
const MIN = 60000
const block = (a: number, b: number) => ({ startMs: BASE + a * MIN, endMs: BASE + b * MIN })
const win = (a: number, b: number) => ({ fromMs: BASE + a * MIN, toMs: BASE + b * MIN })
const fixture = () => [block(0, 4), block(34, 38)]
const baselineGap = () => buildNetGaps(fixture(), { thresholdSeconds: 600 }).counted[0].seconds

beforeEach(async () => {
  await resetDb()
  await testDb()
})

describe("engine suppression (S3/S5)", () => {
  it("partial: declared 14:05-14:20 removes exactly 15 min", () => {
    const net = buildNetGaps(fixture(), { thresholdSeconds: 600, productivity: [win(5, 20)] })
    assert.equal(baselineGap() - net.counted[0].seconds, 15 * 60)
    assert.equal(net.productivityWindows[0].seconds, 15 * 60)
  })

  it("full: declared 14:00-14:40 removes the whole bache", () => {
    const net = buildNetGaps(fixture(), { thresholdSeconds: 600, productivity: [win(0, 40)] })
    assert.equal(net.counted.length, 0)
    assert.equal(net.totalSeconds, 0)
    assert.equal(net.productivityWindows[0].seconds, baselineGap())
  })

  it("meeting+declared overlap subtracts the union once (19 min, not 29)", () => {
    const net = buildNetGaps(fixture(), { thresholdSeconds: 600, busy: [win(4, 14)], productivity: [win(9, 24)] })
    assert.equal(baselineGap() - net.counted[0].seconds, 19 * 60)
  })

  it("positional: productivity is the 5th arg, coverage the 4th", () => {
    assert.equal(platformDayExcessGapRanges(fixture(), [], 0, []).length, 1)
    assert.equal(platformDayExcessGapRanges(fixture(), [], 0, [], [win(0, 40)]).length, 0)
  })
})

async function seedPerson(id: string, email: string) {
  await mutate(
    "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
    [id, id, id, new Date(at("09:00")).toISOString(), email],
  )
}

describe("repo + switch (S8/S10/S12)", () => {
  it("revoke by id closes with revoked and keeps the row", async () => {
    await seedPerson("p1", "p1@x.com")
    const member = await addProductivityMember({ email: "p1@x.com", actorUserId: "user-pm", now: new Date(at("10:00")) })
    assert.equal(member.personId, "p1")
    await openProductivityInterval({ personId: "p1", actorUserId: "person:p1", now: new Date(at("10:30")) })
    const res = await revokeProductivityMember({ id: member.id, actorUserId: "user-pm", now: new Date(at("11:00")) })
    assert.equal(res.closedInterval?.closedReason, "revoked")
    const rows = await query<{ ended_at: string | null; closed_reason: string | null }>(
      "SELECT ended_at, closed_reason FROM productivity_hours WHERE person_id = ?",
      ["p1"],
    )
    assert.equal(rows.length, 1)
    assert.equal(rows[0].closed_reason, "revoked")
    assert.ok(rows[0].ended_at)
  })

  it("non-member activation is rejected server-side with zero rows", async () => {
    await seedPerson("p9", "p9@x.com")
    assert.equal((await activateProductivityHours("p9", new Date(at("10:30")))).ok, false)
    const rows = await query<{ n: number }>("SELECT COUNT(*) AS n FROM productivity_hours")
    assert.equal(Number(rows[0].n), 0)
    assert.equal((await getProductivitySwitchState("p9", new Date(at("10:30")))).enabled, false)
  })

  it("17:35 ART cutoff: a close after it lands on the cutoff with auto_day_end", async () => {
    assert.equal(endOfProductivityDayIso("2026-11-18"), "2026-11-18T20:35:00.000Z")
    await seedPerson("p3", "p3@x.com")
    await addProductivityMember({ email: "p3@x.com", actorUserId: "user-pm", now: new Date(at("10:00")) })
    await openProductivityInterval({ personId: "p3", actorUserId: "person:p3", now: new Date(at("17:30")) })
    const closed = await closeProductivityInterval({
      personId: "p3",
      actorUserId: "person:p3",
      reason: "user",
      now: new Date(at("19:30")),
    })
    assert.equal(closed?.closedReason, "auto_day_end")
    assert.equal(closed?.endedAt, "2026-11-18T20:35:00.000Z")
  })
})
