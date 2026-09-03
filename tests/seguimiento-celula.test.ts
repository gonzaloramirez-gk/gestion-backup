/**
 * Seguimiento cross-célula — pills de auditoría del supervisor.
 *
 * Patrón tests/seguimiento-matching.test.ts (node:test + temp-file libsql
 * por test vía tests/helpers/db.ts).
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import {
  getCelulaDailyReport,
  getMemberDayDeliveries,
  getSupervisorDailyReport,
} from "@/lib/services/seguimiento"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string, celula: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
    args: [id, username, "hash", celula, new Date().toISOString()],
  })
}

async function seedPerson(canonical: string, displayName: string, email: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
    args: [canonical, canonical, displayName, new Date().toISOString(), email],
  })
}

async function seedMember(
  id: string,
  userId: string,
  name: string,
  personId: string,
  status = "active",
): Promise<void> {
  const now = new Date().toISOString()
  await db.execute({
    sql: `INSERT INTO members
          (id, user_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at, person_id)
          VALUES (?, ?, ?, '', '#0a84ff', ?, ?, NULL, 30, NULL, ?, ?)`,
    args: [id, userId, name, status, now, now, personId],
  })
}

const DAY = "2026-10-09"
const NOON = "2026-10-09T12:00:00.000Z" // 09:00 ART → art_date 2026-10-09

async function seedTwoCelulas(): Promise<void> {
  await seedUser("sup-a", "sup.a@grupokelsoft.com", "Celula A")
  await seedUser("sup-b", "sup.b@grupokelsoft.com", "Celula B")
  await seedUser("u-juan", "juan.munoz@grupokelsoft.com", null)
  await seedPerson("juan.munoz", "Juan Muñoz", "juan.munoz@grupokelsoft.com")
  await seedPerson("lucia.fernandez", "Lucía Fernández", "lucia.fernandez@grupokelsoft.com")
  await seedPerson("pedro.sosa", "Pedro Sosa", "pedro.sosa@grupokelsoft.com")
  await seedMember("m-juan", "sup-a", "Juan Muñoz", "juan.munoz")
  await seedMember("m-lucia", "sup-a", "Lucía Fernández", "lucia.fernandez")
  await seedMember("m-pedro", "sup-b", "Pedro Sosa", "pedro.sosa")

  await upsertInitiative({ schemaId: "s1", name: "Init 1" })
  await upsertDelivery({ eventId: 41, schemaId: "s1", taskId: "t1", rpcUsername: "juan.munoz", rpcFullName: "Juan Muñoz", submittedAt: NOON, durationSeconds: 100 })
  await upsertDelivery({ eventId: 42, schemaId: "s1", taskId: "t2", rpcUsername: "pedro.sosa", rpcFullName: "Pedro Sosa", submittedAt: NOON, durationSeconds: 200 })
  await upsertDelivery({ eventId: 43, schemaId: "s1", taskId: "tf", rpcUsername: "fantasma.perez", rpcFullName: "Fantasma Pérez", submittedAt: NOON, durationSeconds: 50 })
}

describe("getCelulaDailyReport — reporte por célula sobre el mismo núcleo", () => {
  beforeEach(seedTwoCelulas)

  it("miembros de la célula incluida, de la otra excluidos; ceros NO listados pero contados", async () => {
    const report = await getCelulaDailyReport("Celula A", DAY, "s1")
    // Lucía no entregó: la regla del usuario es "1 tarea realizada para
    // mostrarlo", así que no está en ranked — pero se cuenta en zeroCount
    // (KPI "En cero": señal, no lista).
    assert.deepEqual(
      report.ranked.map((r) => r.stats.displayName),
      ["Juan Muñoz"],
    )
    assert.equal(report.ranked[0].stats.tareas, 1)
    assert.equal(report.zeroCount, 1)
    assert.ok(!report.ranked.some((r) => r.stats.displayName === "Pedro Sosa"))
  })

  it("día sin entregas → ranked vacío pero zeroCount cuenta todo el roster", async () => {
    const report = await getCelulaDailyReport("Celula A", "2026-10-10", "s1")
    assert.deepEqual(report.ranked, [])
    assert.equal(report.zeroCount, 2) // m-juan + m-lucia
  })

  it("la otra célula muestra solo a sus miembros", async () => {
    const report = await getCelulaDailyReport("Celula B", DAY, "s1")
    assert.equal(report.ranked.length, 1)
    assert.equal(report.ranked[0].stats.displayName, "Pedro Sosa")
    assert.equal(report.ranked[0].stats.tareas, 1)
  })

  it("el bucket sin vincular es global en ambas vistas", async () => {
    const a = await getCelulaDailyReport("Celula A", DAY, "s1")
    const b = await getCelulaDailyReport("Celula B", DAY, "s1")
    assert.equal(a.unlinked.length, 1)
    assert.equal(a.unlinked[0].rpcUsername, "fantasma.perez")
    assert.deepEqual(
      b.unlinked.map((u) => u.rpcUsername),
      ["fantasma.perez"],
    )
  })

  it("célula desconocida → roster vacío (como default sin miembros)", async () => {
    const report = await getCelulaDailyReport("Celula Inexistente", DAY, "s1")
    assert.deepEqual(report.ranked, [])
    // El bucket global sigue visible aunque no haya roster.
    assert.equal(report.unlinked.length, 1)
  })

  it("equivalencia: getCelulaDailyReport(miCelula) == getSupervisorDailyReport (mismo conjunto y orden)", async () => {
    const byCelula = await getCelulaDailyReport("Celula A", DAY, "s1")
    const own = await getSupervisorDailyReport("sup-a", DAY, "s1")
    assert.deepEqual(
      byCelula.ranked.map((r) => r.key),
      own.ranked.map((r) => r.key),
    )
    assert.deepEqual(
      byCelula.ranked.map((r) => r.stats),
      own.ranked.map((r) => r.stats),
    )
    assert.deepEqual(byCelula.unlinked, own.unlinked)
  })
})

describe("getMemberDayDeliveries — drill-down cross-célula", () => {
  beforeEach(seedTwoCelulas)

  it("permite auditar un miembro de otra célula", async () => {
    const rows = await getMemberDayDeliveries("sup-a", DAY, "s1", "m-pedro")
    assert.deepEqual(
      rows.map((r) => r.event_id),
      [42],
    )
  })

  it("memberId inexistente → No autorizado", async () => {
    await assert.rejects(getMemberDayDeliveries("sup-a", DAY, null, "m-unknown"), /No autorizado/)
  })
})
