/**
 * Sanction defaults to approved at write — offline suite (temp libsql).
 *
 * Contract: sanction rows persist `approved` (imposed, not requested) even
 * when the caller omits status or passes `pending`; vacation/license/
 * sickness/holiday keep the `pending` default. Hover pending flag
 * (`entry.status === "pending"` in leave-timeline.tsx) is false for
 * sanctions, true for pending vacation.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { resetDb, testDb } from "./helpers/db"
import { insertMember } from "@/lib/db/repos/members"
import { insertTimeOff } from "@/lib/db/repos/timeoff"
import { createTimeOff } from "@/lib/services/timeoff"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', 'M6', ?)",
    args: [id, username, "hash", new Date().toISOString()],
  })
}

describe("sanction defaults to approved at write", () => {
  it("createTimeOff sanction without status persists approved", async () => {
    await seedUser("user-s1", "s1")
    const member = await insertMember("user-s1", { name: "Sanc Uno", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const created = await createTimeOff("user-s1", {
      memberId: member.id,
      startDate: "2026-09-26",
      endDate: "2026-09-28",
      type: "sanction",
    })
    assert.equal(created.type, "sanction")
    // Hover pending flag (leave-timeline.tsx:360,363) — compute before
    // assert-narrowing.
    const pending = created.status === "pending"
    assert.equal(created.status, "approved")
    assert.equal(pending, false)
  })

  it("sanction forces approved even when caller passes pending", async () => {
    await seedUser("user-s2", "s2")
    const member = await insertMember("user-s2", { name: "Sanc Dos", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const created = await insertTimeOff("user-s2", {
      memberId: member.id,
      startDate: "2026-09-26",
      endDate: "2026-09-28",
      type: "sanction",
      status: "pending",
    })
    assert.equal(created.status, "approved")
  })

  it("vacation/license/sickness/holiday default to pending", async () => {
    await seedUser("user-o1", "o1")
    const member = await insertMember("user-o1", { name: "Otro Uno", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    for (const type of ["vacation", "license", "sickness", "holiday"] as const) {
      const created = await createTimeOff("user-o1", {
        memberId: member.id,
        startDate: "2026-09-26",
        endDate: "2026-09-27",
        type,
      })
      assert.equal(created.type, type)
      const isPending = created.status === "pending"
      assert.equal(created.status, "pending")
      // Hover pending flag stays true for pending requests.
      assert.equal(isPending, true)
    }
  })

  it("explicit approved status still flows through for non-sanction (form path)", async () => {
    await seedUser("user-o2", "o2")
    const member = await insertMember("user-o2", { name: "Otro Dos", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const created = await createTimeOff("user-o2", {
      memberId: member.id,
      startDate: "2026-09-26",
      endDate: "2026-09-27",
      type: "vacation",
      status: "approved",
    })
    assert.equal(created.status, "approved")
  })
})
