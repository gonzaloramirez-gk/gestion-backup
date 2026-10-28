/**
 * Ranking del wordle partido en DOS tablas (pedido 2026-10-28):
 * - `users`: empleados. Lo único que ve una persona.
 * - `supervisors`: cuentas internas (`users.role` supervisor o PM).
 *
 * El corte es server-side: la tabla de supervisores ni siquiera viaja a un
 * empleado. Acá se testea la pieza pura (el split) y la resolución de quién es
 * cuenta interna contra la base principal.
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"

import { splitRankingByStaff, staffLeagueEmails } from "@/lib/wordle/ranking"
import { resetDb, testDb } from "./helpers/db"

const ROWS = [
  { email: "ana@x.com", total: 30 },
  { email: "Sup@X.com", total: 20 },
  { email: "pm@x.com", total: 10 },
  { email: "beto@x.com", total: 5 },
]

describe("split del ranking en usuarios y supervisores", () => {
  it("staff (supervisor + PM) va a supervisores y el resto a usuarios", () => {
    const { users, supervisors } = splitRankingByStaff(ROWS, new Set(["sup@x.com", "pm@x.com"]))
    assert.deepEqual(users.map((row) => row.email), ["ana@x.com", "beto@x.com"])
    assert.deepEqual(supervisors.map((row) => row.email), ["Sup@X.com", "pm@x.com"])
  })

  it("compara sin importar mayúsculas ni espacios y conserva el orden", () => {
    const { users, supervisors } = splitRankingByStaff(ROWS, new Set(["  SUP@x.com "]))
    assert.deepEqual(supervisors.map((row) => row.email), ["Sup@X.com"])
    assert.deepEqual(users.map((row) => row.email), ["ana@x.com", "pm@x.com", "beto@x.com"])
  })

  it("sin cuentas internas, todos son usuarios y supervisores queda vacío", () => {
    const { users, supervisors } = splitRankingByStaff(ROWS, new Set())
    assert.equal(users.length, 4)
    assert.equal(supervisors.length, 0)
  })

  it("no muta las filas ni el orden de entrada", () => {
    const rows = [{ email: "b@x.com", total: 1 }, { email: "a@x.com", total: 2 }]
    const { users } = splitRankingByStaff(rows, new Set())
    assert.deepEqual(users.map((row) => row.email), ["b@x.com", "a@x.com"])
  })
})

describe("staffLeagueEmails", () => {
  beforeEach(async () => {
    await resetDb()
    await testDb()
  })

  it("incluye supervisor y PM; slack_email manda y username es el fallback", async () => {
    const db = await testDb()
    const insert = (id: string, username: string, role: string, slack: string | null) =>
      db.execute({
        sql: `INSERT INTO users (id, username, password_hash, created_at, role, slack_email)
              VALUES (?, ?, 'x', '2026-10-28T00:00:00.000Z', ?, ?)`,
        args: [id, username, role, slack],
      })
    await insert("u-sup", "sup1", "supervisor", "Sup1@Grupokelsoft.com")
    await insert("u-pm", "pm@x.com", "pm", null)
    await insert("u-emp", "emp@x.com", "employee", "emp@x.com")

    const emails = await staffLeagueEmails()
    assert.equal(emails.has("sup1@grupokelsoft.com"), true, "usa slack_email normalizado")
    assert.equal(emails.has("pm@x.com"), true, "cae al username cuando no hay slack_email")
    assert.equal(emails.has("emp@x.com"), false, "un empleado no es cuenta interna")
  })
})
