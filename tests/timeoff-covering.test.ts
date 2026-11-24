/**
 * `listTimeOffCovering` — ausencias manuales que cubren UNA fecha, de cualquier
 * tenant (2026-11-23). Alimenta el badge de licencias de /captchas: el
 * supervisor tiene que ver que la persona está de licencia y no que "no hizo
 * ninguna" captcha.
 *
 * Reglas: [start, end] inclusive, pending y approved cuentan (la ausencia ya
 * está cargada), rechazadas no, sanciones no.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { resetDb, testDb } from "./helpers/db"
import { insertMember } from "@/lib/db/repos/members"
import { insertTimeOff, listTimeOffCovering } from "@/lib/db/repos/timeoff"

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

async function seedMember(userId: string, name: string): Promise<string> {
  const member = await insertMember(userId, {
    name,
    role: "",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt: "2026-01-01",
  })
  return member.id
}

describe("listTimeOffCovering", () => {
  it("trae vacaciones/licencias que cubren la fecha y descarta rechazadas, sanciones y fuera de rango", async () => {
    await seedUser("user-cov", "cov")
    const vacationMember = await seedMember("user-cov", "Vacaciones Uno")
    const rejectedMember = await seedMember("user-cov", "Rechazada Dos")
    const sanctionMember = await seedMember("user-cov", "Sancion Tres")
    const outsideMember = await seedMember("user-cov", "Fuera Cuatro")

    await insertTimeOff("user-cov", {
      memberId: vacationMember,
      startDate: "2026-11-20",
      endDate: "2026-11-24",
      type: "vacation",
      status: "pending",
    })
    await insertTimeOff("user-cov", {
      memberId: rejectedMember,
      startDate: "2026-11-23",
      endDate: "2026-11-23",
      type: "license",
      status: "rejected",
    })
    await insertTimeOff("user-cov", {
      memberId: sanctionMember,
      startDate: "2026-11-23",
      endDate: "2026-11-23",
      type: "sanction",
    })
    await insertTimeOff("user-cov", {
      memberId: outsideMember,
      startDate: "2026-11-24",
      endDate: "2026-11-26",
      type: "sickness",
      status: "approved",
    })

    const rows = await listTimeOffCovering("2026-11-23")
    assert.equal(rows.length, 1, "solo la ausencia que cubre el 23")
    assert.equal(rows[0].memberId, vacationMember)
    assert.equal(rows[0].type, "vacation")
    assert.equal(rows[0].status, "pending", "pending también cuenta: está cargada")
  })

  it("el borde del rango es inclusivo en start y end", async () => {
    await seedUser("user-edge", "edge")
    const member = await seedMember("user-edge", "Borde Uno")
    await insertTimeOff("user-edge", {
      memberId: member,
      startDate: "2026-11-23",
      endDate: "2026-11-23",
      type: "license",
      status: "approved",
    })
    assert.equal((await listTimeOffCovering("2026-11-23")).length, 1)
    assert.equal((await listTimeOffCovering("2026-11-22")).length, 0)
    assert.equal((await listTimeOffCovering("2026-11-24")).length, 0)
  })
})
