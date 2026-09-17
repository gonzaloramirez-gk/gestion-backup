/**
 * Roster precargado de /guardias: supervisores + PMs. Fuente ÚNICA compartida
 * por el pool del cliente (`app/guardias/page.tsx`) y la clasificación de zonas
 * del server (`loadGuardiasRosterPersonIds`). Sin nombres hardcodeados: los PMs
 * salen de `users.role = 'pm'`.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"

import { listGuardiasPreloadedUsers, listUsersByRole } from "@/lib/db/repos/users"
import { resetDb, testDb } from "./helpers/db"

beforeEach(async () => {
  await resetDb()
  await testDb()
})

describe("listGuardiasPreloadedUsers", () => {
  it("incluye supervisores y PMs sin hardcodear nombres", async () => {
    const preloaded = await listGuardiasPreloadedUsers()
    const roles = new Set(preloaded.map((user) => user.role))
    assert.ok(roles.has("supervisor"))
    assert.ok(roles.has("pm"))
  })

  it("es la unión exacta de ambos roles", async () => {
    const [supervisors, pms] = await Promise.all([
      listUsersByRole("supervisor"),
      listUsersByRole("pm"),
    ])
    const preloaded = await listGuardiasPreloadedUsers()
    assert.equal(preloaded.length, supervisors.length + pms.length)
    const ids = new Set(preloaded.map((user) => user.id))
    for (const user of [...supervisors, ...pms]) {
      assert.ok(ids.has(user.id))
    }
  })
})
