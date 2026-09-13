/**
 * Weekend roster — in-modal guardias sync (single-day read).
 *
 * Pattern: tests/task-groups.test.ts (node:test + temp-file libsql DB per
 * test via tests/helpers/db.ts). Covers the pure weekend helpers
 * (lib/domain/weekend-groups.ts) and the roster level with a real DB
 * (lib/services/weekend-groups-sync.ts + getWeekendRosterCore): every roster
 * id lands in exactly one of matched/unrecognized, dangling ids never fail,
 * and an empty day resolves to two empty lists.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import {
  formatWeekendShort,
  nextSaturdayISO,
  resolveEffectiveWeekend,
} from "@/lib/domain/weekend-groups"
import { getWeekendRosterForDate } from "@/lib/services/weekend-groups-sync"
import { getWeekendRosterCore } from "@/lib/actions/task-groups-core"
import { upsertWeekendAssignment } from "@/lib/db/repos/weekend"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string, role: "supervisor" | "pm" = "supervisor"): Promise<void> {
  // NB: usernames must not collide with the seeded defaults (gonza/admin).
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, ?, NULL, ?)",
    args: [id, username, "hash", role, new Date().toISOString()],
  })
}

async function seedPerson(id: string, displayName: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
    args: [id, id, displayName, new Date().toISOString()],
  })
}

/** Raw assignment row, bypassing the people-ensuring save path (for ghost ids). */
async function seedAssignmentRaw(date: string, personId: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO weekend_assignments (id, date, person_id, created_by, created_at, is_on_duty) VALUES (?, ?, ?, NULL, ?, 0)",
    args: [`row-${date}-${personId}`, date, personId, new Date().toISOString()],
  })
}

const SAT = "2026-09-12"
const SUN = "2026-09-13"

describe("weekend-groups domain helpers (pure)", () => {
  it("nextSaturdayISO returns today on Saturday, otherwise the coming Saturday", () => {
    assert.equal(nextSaturdayISO("2026-09-07"), SAT) // Monday → Saturday
    assert.equal(nextSaturdayISO(SAT), SAT) // Saturday → same day
    assert.equal(nextSaturdayISO(SUN), "2026-09-19") // Sunday → next Saturday
    assert.equal(nextSaturdayISO("2026-09-11"), SAT) // Friday → next day
  })

  it("resolveEffectiveWeekend falls back to next Saturday + Sunday", () => {
    assert.deepEqual(resolveEffectiveWeekend({}, "2026-09-07"), { saturdayDate: SAT, sundayDate: SUN })
    assert.deepEqual(resolveEffectiveWeekend({ sab: "no-fecha" }, "2026-09-07"), {
      saturdayDate: SAT,
      sundayDate: SUN,
    })
  })

  it("resolveEffectiveWeekend honors ?sab=/?dom= and derives Sunday from an explicit Saturday", () => {
    assert.deepEqual(resolveEffectiveWeekend({ sab: "2026-09-19", dom: "2026-09-20" }, "2026-09-07"), {
      saturdayDate: "2026-09-19",
      sundayDate: "2026-09-20",
    })
    assert.deepEqual(resolveEffectiveWeekend({ sab: "2026-09-19" }, "2026-09-07"), {
      saturdayDate: "2026-09-19",
      sundayDate: "2026-09-20",
    })
    assert.deepEqual(resolveEffectiveWeekend({ dom: "2026-09-27" }, "2026-09-07"), {
      saturdayDate: SAT,
      sundayDate: "2026-09-27",
    })
  })

  it("formatWeekendShort renders the weekend range label", () => {
    assert.equal(formatWeekendShort(SAT, SUN), "Sáb 12 / Dom 13")
  })
})

describe("getWeekendRosterForDate", () => {
  it("splits the exact-date roster into matched vs unrecognized (on-duty flag ignored)", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedPerson("maria.gomez", "Maria Gomez")
    await upsertWeekendAssignment(SAT, "juan.perez", "user-a", true)
    await upsertWeekendAssignment(SAT, "maria.gomez", "user-a", false)
    await upsertWeekendAssignment(SUN, "juan.perez", "user-a", false)
    // weekend_assignments.person_id REFERENCES people(id) IS enforced by the
    // local client, so the orphan row is seeded with FK checks off (it can
    // still exist in environments without enforcement).
    await db.execute("PRAGMA foreign_keys = OFF")
    await seedAssignmentRaw(SAT, "fantasma")
    await db.execute("PRAGMA foreign_keys = ON")

    const roster = await getWeekendRosterForDate(SAT)

    assert.deepEqual(roster.matched.sort(), ["juan.perez", "maria.gomez"])
    assert.deepEqual(roster.unrecognized, ["fantasma"])
  })

  it("dangling ids land in unrecognized instead of failing the fetch", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await upsertWeekendAssignment(SAT, "juan.perez", "user-a", false)
    await db.execute("PRAGMA foreign_keys = OFF")
    await seedAssignmentRaw(SAT, "fantasma")
    await db.execute("PRAGMA foreign_keys = ON")

    const roster = await getWeekendRosterForDate(SAT)

    assert.deepEqual(roster.matched, ["juan.perez"])
    assert.deepEqual(roster.unrecognized, ["fantasma"])
  })

  it("empty day resolves to empty matched and empty unrecognized", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await upsertWeekendAssignment(SAT, "juan.perez", "user-a", false)

    const roster = await getWeekendRosterForDate(SUN)

    assert.deepEqual(roster.matched, [])
    assert.deepEqual(roster.unrecognized, [])
  })

  it("only the requested date is read — the other day never leaks in", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedPerson("maria.gomez", "Maria Gomez")
    await upsertWeekendAssignment(SAT, "juan.perez", "user-a", false)
    await upsertWeekendAssignment(SUN, "maria.gomez", "user-a", false)

    const roster = await getWeekendRosterForDate(SUN)

    assert.deepEqual(roster.matched, ["maria.gomez"])
    assert.deepEqual(roster.unrecognized, [])
  })

  it("rejects invalid dates", async () => {
    await seedUser("user-a", "alice")
    await assert.rejects(() => getWeekendRosterForDate("no-fecha"), /La fecha no es válida/)
  })
})

describe("getWeekendRosterCore — supervisor-only guard", () => {
  it("rejects a PM", async () => {
    await seedUser("user-a", "alice")
    await seedUser("user-pm", "pmcarlos", "pm")
    await seedPerson("juan.perez", "Juan Perez")
    await upsertWeekendAssignment(SAT, "juan.perez", "user-a", false)

    const result = await getWeekendRosterCore("user-pm", SAT)

    assert.equal(result.ok, false)
    assert.equal("error" in result && result.error, "Solo los supervisores pueden administrar grupos.")
  })

  it("lets a supervisor fetch the single-day roster through the core", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await upsertWeekendAssignment(SAT, "juan.perez", "user-a", false)

    const result = await getWeekendRosterCore("user-a", SAT)

    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.deepEqual(result.data.matched, ["juan.perez"])
    assert.deepEqual(result.data.unrecognized, [])
  })
})
