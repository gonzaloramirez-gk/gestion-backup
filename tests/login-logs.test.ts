/**
 * listLogsByPerson — historial paginado de accesos de una persona.
 *
 * Cubre: orden más reciente → más antiguo, paginación (10 por página), total
 * correcto, y persona sin logs → página vacía con total 0.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { insertLog, listLogsByPerson } from "@/lib/db/repos/login-logs"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedPersonAndLogs(count: number): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
    args: ["juan.perez", "juan.perez", "Juan Perez", new Date().toISOString()],
  })
  for (let i = 0; i < count; i++) {
    await insertLog({
      personId: "juan.perez",
      email: "juan.perez@grupokelsoft.com",
      loggedInAt: `2026-08-${String(20 - i).padStart(2, "0")}T12:00:00.000Z`,
      ip: `10.0.0.${i}`,
      userAgent: "test",
      matched: true,
    })
  }
}

describe("listLogsByPerson — historial paginado", () => {
  it("devuelve los logs del más reciente al más antiguo", async () => {
    await seedPersonAndLogs(3)
    const { logs, total } = await listLogsByPerson("juan.perez", { offset: 0, limit: 10 })

    assert.equal(total, 3)
    assert.equal(logs.length, 3)
    // Orden desc por fecha: 18/08 (10.0.0.0) es el más reciente.
    assert.deepEqual(
      logs.map((l) => l.ip),
      ["10.0.0.0", "10.0.0.1", "10.0.0.2"],
    )
  })

  it("pagina 10 por página y mantiene el total", async () => {
    await seedPersonAndLogs(25)

    const first = await listLogsByPerson("juan.perez", { offset: 0, limit: 10 })
    assert.equal(first.total, 25)
    assert.equal(first.logs.length, 10)

    const third = await listLogsByPerson("juan.perez", { offset: 20, limit: 10 })
    assert.equal(third.logs.length, 5)

    const beyond = await listLogsByPerson("juan.perez", { offset: 30, limit: 10 })
    assert.equal(beyond.logs.length, 0)
  })

  it("persona sin logs → página vacía con total 0", async () => {
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
      args: ["sin.logs", "sin.logs", "Sin Logs", new Date().toISOString()],
    })
    const { logs, total } = await listLogsByPerson("sin.logs", { offset: 0, limit: 10 })
    assert.equal(total, 0)
    assert.equal(logs.length, 0)
  })
})
