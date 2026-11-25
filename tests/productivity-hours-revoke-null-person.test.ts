/**
 * S12: revoking must close the open interval even when `person_id` was not
 * resolved at add time (the PM enabled an email before the person existed).
 *
 * Regression for the blocker found by the independent verification of T11: the
 * interval stayed open, so the mode kept suppressing baches after the permission
 * was gone and the next-day job closed it as `auto_stale` instead of `revoked`.
 */
import assert from "node:assert/strict"
import { beforeEach, it } from "node:test"

import { mutate } from "@/lib/db/query"
import {
  addProductivityMember,
  findOpenProductivityInterval,
  isProductivityMember,
  revokeProductivityMember,
} from "@/lib/db/repos/productivity-hours"
import { activateProductivityHours } from "@/lib/services/productivity-hours"
import { resetDb, testDb } from "./helpers/db"

const at = (hhmm: string) => Date.parse("2026-11-18T" + hhmm + ":00.000-03:00")

async function seedPerson(id: string, email: string) {
  await mutate(
    "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
    [id, id, id, new Date(at("09:00")).toISOString(), email],
  )
}

beforeEach(async () => {
  await resetDb()
  await testDb()
})

it("revoking a member added before the person existed closes the open interval", async () => {
  const member = await addProductivityMember({
    email: "new.hire@x.com",
    actorUserId: "user-pm",
    now: new Date(at("10:00")),
  })
  assert.equal(member.personId, null)

  await seedPerson("p2", "new.hire@x.com")
  assert.equal(await isProductivityMember({ personId: "p2", email: "new.hire@x.com" }), true)
  assert.equal((await activateProductivityHours("p2", new Date(at("10:30")))).ok, true)

  await revokeProductivityMember({ id: member.id, actorUserId: "user-pm", now: new Date(at("11:00")) })

  assert.equal(await isProductivityMember({ personId: "p2", email: "new.hire@x.com" }), false)
  assert.equal(await findOpenProductivityInterval("p2"), null, "S12: revoking must close the open interval")
})
