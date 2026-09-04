/**
 * Seguimiento — matching + reporte diario + iniciativas activas.
 *
 * Patrón tests/task-groups.test.ts (node:test + temp-file libsql por test vía
 * tests/helpers/db.ts; el boot corre migrate(), así que 049/050 se ejercitan
 * en cada test).
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { upsertHolidays } from "@/lib/db/repos/holidays"
import { getActiveInitiatives, getMemberDayDeliveries, getSupervisorDailyReport, matchRpcUser, preloadRpcMatches } from "@/lib/services/seguimiento"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', NULL, ?)",
    args: [id, username, "hash", new Date().toISOString()],
  })
}

async function seedPerson(canonical: string, displayName: string, email: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
    args: [canonical, canonical, displayName, new Date().toISOString(), email],
  })
}

async function seedMember(id: string, userId: string, name: string, personId: string): Promise<void> {
  const now = new Date().toISOString()
  await db.execute({
    sql: `INSERT INTO members
          (id, user_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at, person_id)
          VALUES (?, ?, ?, '', '#0a84ff', 'active', ?, NULL, 30, NULL, ?, ?)`,
    args: [id, userId, name, now, now, personId],
  })
}

const DAY = "2026-10-09"
const NOON = "2026-10-09T12:00:00.000Z" // 09:00 ART → art_date 2026-10-09

describe("matchRpcUser — email exacto, canónico, no-match → bucket", () => {
  beforeEach(async () => {
    await seedUser("u-juan", "juan.munoz@grupokelsoft.com")
    await seedPerson("juan.munoz", "Juan Muñoz", "juan.munoz@grupokelsoft.com")
    await seedPerson("pedro.sosa", "Pedro Sosa", null)
  })

  it("matchea por email exacto", async () => {
    const match = await matchRpcUser("juan.munoz", "Juan Patricio Muñoz")
    assert.equal(match.status, "matched")
    assert.equal(match.via, "email")
    if (match.status === "matched") assert.equal(match.personId, "juan.munoz")
  })

  it("el email es case-insensitive", async () => {
    const match = await matchRpcUser("JUAN.MUNOZ", "Juan Muñoz")
    assert.equal(match.status, "matched")
    assert.equal(match.via, "email")
  })

  it("sin email hace fallback al nombre canónico", async () => {
    const match = await matchRpcUser("pedro.sosa", "Pedro Sosa")
    assert.equal(match.status, "matched")
    assert.equal(match.via, "canonical")
    if (match.status === "matched") assert.equal(match.personId, "pedro.sosa")
  })

  it("sin match va al bucket sin vincular (visible, con email derivado)", async () => {
    const match = await matchRpcUser("fantasma.perez", "Fantasma Pérez")
    assert.equal(match.status, "unlinked")
    assert.equal(match.personId, null)
    assert.equal(match.email, "fantasma.perez@grupokelsoft.com")
  })
})

describe("preloadRpcMatches — bulk equivale al match fila por fila", () => {
  beforeEach(async () => {
    await seedUser("u-juan", "juan.munoz@grupokelsoft.com")
    await seedPerson("juan.munoz", "Juan Muñoz", "juan.munoz@grupokelsoft.com")
    await seedPerson("pedro.sosa", "Pedro Sosa", null)
  })

  it("devuelve lo mismo que matchRpcUser para cada variante", async () => {
    const inputs = [
      { rpcUsername: "juan.munoz", rpcFullName: "Juan Patricio Muñoz" },
      { rpcUsername: "JUAN.MUNOZ", rpcFullName: "Juan Muñoz" },
      { rpcUsername: "  juan.munoz  ", rpcFullName: "Juan Muñoz" },
      { rpcUsername: "pedro.sosa", rpcFullName: "Pedro Sosa" },
      { rpcUsername: "fantasma.perez", rpcFullName: "Fantasma Pérez" },
    ]
    const bulk = await preloadRpcMatches(inputs)
    assert.equal(bulk.size, 3) // "juan.munoz" ×3 variantes colapsan en una clave
    for (const input of inputs) {
      const expected = await matchRpcUser(input.rpcUsername, input.rpcFullName)
      assert.deepEqual(bulk.get(input.rpcUsername.trim().toLowerCase()), expected)
    }
  })

  it("vacío no consulta y devuelve mapa vacío", async () => {
    assert.deepEqual([...(await preloadRpcMatches([])).entries()], [])
  })
})

describe("migration 049/050 — tablas e índices tras el boot", () => {
  it("crea initiatives e initiative_deliveries con sus índices", async () => {
    const tables = await db.execute(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('initiatives', 'initiative_deliveries') ORDER BY name",
    )
    assert.deepEqual(
      tables.rows.map((r) => (r as unknown as { name: string }).name),
      ["initiative_deliveries", "initiatives"],
    )
    const indices = await db.execute(
      `SELECT name FROM sqlite_master WHERE type = 'index'
       AND name IN ('idx_initiative_deliveries_schema_date', 'idx_initiative_deliveries_user_date', 'idx_initiative_deliveries_art_date') ORDER BY name`,
    )
    assert.deepEqual(
      indices.rows.map((r) => (r as unknown as { name: string }).name),
      [
        "idx_initiative_deliveries_art_date",
        "idx_initiative_deliveries_schema_date",
        "idx_initiative_deliveries_user_date",
      ],
    )
  })

  it("upsertDelivery es idempotente por event_id y deriva art_date (ignora submitted_date RPC)", async () => {
    await upsertInitiative({ schemaId: "s1", name: "Init 1" })
    const input = {
      eventId: 1,
      schemaId: "s1",
      taskId: "t1",
      rpcUsername: "juan.munoz",
      submittedAt: "2026-09-03T19:08:48.729Z", // 16:08 ART → art_date 2026-09-03
      durationSeconds: "246.586120",
      attemptNumber: 1,
    }
    await upsertDelivery(input)
    await upsertDelivery({ ...input, durationSeconds: "999" }) // reintento de ingesta: pisa, no duplica
    const rows = await db.execute("SELECT event_id, art_date, duration_seconds FROM initiative_deliveries")
    assert.equal(rows.rows.length, 1)
    const row = rows.rows[0] as unknown as { event_id: number; art_date: string; duration_seconds: number }
    assert.equal(row.art_date, "2026-09-03")
    assert.ok(Math.abs(row.duration_seconds - 999) < 1e-9)
  })

  it("upsertInitiative es first-wins para team_owner/bu/track", async () => {
    await upsertInitiative({ schemaId: "s1", name: "Init 1", teamOwner: "CI - 1P", bu: "1P", track: "Priority" })
    await upsertInitiative({ schemaId: "s1", name: "Init 1", teamOwner: "OTRO", bu: "OTRO", track: "OTRO" })
    const row = await db.execute("SELECT team_owner, bu, track FROM initiatives WHERE schema_id = 's1'")
    assert.deepEqual(row.rows[0], { team_owner: "CI - 1P", bu: "1P", track: "Priority" })
  })
})

describe("getActiveInitiatives — DISTINCT schema_id con entregas ese día (global)", () => {
  it("devuelve solo las iniciativas con art_date = fecha", async () => {
    await upsertInitiative({ schemaId: "s1", name: "B Init" })
    await upsertInitiative({ schemaId: "s2", name: "A Init" })
    await upsertInitiative({ schemaId: "s3", name: "Otra fecha" })
    await upsertDelivery({ eventId: 11, schemaId: "s1", taskId: "t1", rpcUsername: "juan.munoz", submittedAt: NOON, durationSeconds: 100 })
    await upsertDelivery({ eventId: 12, schemaId: "s2", taskId: "t2", rpcUsername: "juan.munoz", submittedAt: NOON, durationSeconds: 100 })
    await upsertDelivery({ eventId: 13, schemaId: "s3", taskId: "t3", rpcUsername: "juan.munoz", submittedAt: "2026-10-10T12:00:00.000Z", durationSeconds: 100 })

    const active = await getActiveInitiatives(DAY)
    assert.deepEqual(
      active.map((i) => i.schema_id),
      ["s2", "s1"], // ordenadas por nombre
    )
  })
})

describe("getSupervisorDailyReport — roster propio + ranking + bucket + feriado", () => {
  beforeEach(async () => {
    await seedUser("sup", "sup@grupokelsoft.com")
    await seedUser("u-juan", "juan.munoz@grupokelsoft.com")
    await seedPerson("juan.munoz", "Juan Muñoz", "juan.munoz@grupokelsoft.com")
    await seedPerson("lucia.fernandez", "Lucía Fernández", "lucia.fernandez@grupokelsoft.com")
    await seedMember("m-juan", "sup", "Juan Muñoz", "juan.munoz")
    await seedMember("m-lucia", "sup", "Lucía Fernández", "lucia.fernandez")

    await upsertInitiative({ schemaId: "s1", name: "Init 1" })
    // juan: 1 tarea con 2 intentos.
    await upsertDelivery({ eventId: 21, schemaId: "s1", taskId: "t1", rpcUsername: "juan.munoz", rpcFullName: "Juan Muñoz", submittedAt: "2026-10-09T12:10:00.000Z", durationSeconds: "200", attemptNumber: 1 })
    await upsertDelivery({ eventId: 22, schemaId: "s1", taskId: "t1", rpcUsername: "juan.munoz", rpcFullName: "Juan Muñoz", submittedAt: "2026-10-09T12:12:00.000Z", durationSeconds: "150", attemptNumber: 2 })
    // fantasma: sin match → bucket.
    await upsertDelivery({ eventId: 23, schemaId: "s1", taskId: "tf", rpcUsername: "fantasma.perez", rpcFullName: "Fantasma Pérez", submittedAt: NOON, durationSeconds: 100 })
    // Feriado del día (el reporte lo expone aunque los baches sean intradía).
    await upsertHolidays([{ date: DAY, name: "Feriado de prueba", type: "feriado", source: "manual" }])
  })

  it("rankea peor-primero y NO lista a quien no entregó (regla: 1 tarea para mostrarse)", async () => {
    const report = await getSupervisorDailyReport("sup", DAY, "s1")
    // Lucía está en cero: no aparece en ranked (los ceros no se muestran en
    // las estadísticas) pero se cuenta en zeroCount.
    assert.equal(report.ranked.length, 1)
    assert.equal(report.ranked[0].stats.displayName, "Juan Muñoz")
    assert.equal(report.ranked[0].stats.tareas, 1)
    assert.equal(report.ranked[0].stats.reintentos, 1)
    assert.equal(report.zeroCount, 1)
    assert.ok(!report.ranked.some((r) => r.stats.displayName === "Lucía Fernández"))
  })

  it("expone la timeline del día por miembro (null para quien no entregó)", async () => {
    const report = await getSupervisorDailyReport("sup", DAY, "s1")
    // juan: gana el intento 2 de t1 (150 s) → un intervalo con inicio derivado.
    const juan = report.timelines["m-juan"]
    assert.ok(juan)
    assert.equal(juan.intervals.length, 1)
    assert.equal(juan.intervals[0].taskId, "t1")
    assert.equal(juan.intervals[0].attemptNumber, 2)
    assert.equal(juan.intervals[0].durationSeconds, 150)
    assert.equal(juan.intervals[0].startIso, "2026-10-09T12:09:30.000Z")
    assert.equal(juan.coverage?.endIso, "2026-10-09T12:12:00.000Z")
    // lucía: sin entregas → null (sin timeline).
    assert.equal(report.timelines["m-lucia"], null)
  })

  it("el bucket sin vincular trae a fantasma (visible, nunca silencioso)", async () => {
    const report = await getSupervisorDailyReport("sup", DAY, "s1")
    assert.equal(report.unlinked.length, 1)
    assert.equal(report.unlinked[0].rpcUsername, "fantasma.perez")
    assert.equal(report.unlinked[0].stats.tareas, 1)
  })

  it("expone el feriado del día", async () => {
    const report = await getSupervisorDailyReport("sup", DAY, "s1")
    assert.deepEqual(report.holiday, { date: DAY, name: "Feriado de prueba" })
  })

  it("sin schemaId agrega todas las iniciativas del día", async () => {
    await upsertInitiative({ schemaId: "s2", name: "Init 2" })
    await upsertDelivery({ eventId: 24, schemaId: "s2", taskId: "t9", rpcUsername: "juan.munoz", submittedAt: "2026-10-09T13:00:00.000Z", durationSeconds: 50 })
    const report = await getSupervisorDailyReport("sup", DAY, null)
    const juan = report.ranked.find((r) => r.stats.displayName === "Juan Muñoz")
    assert.equal(juan?.stats.tareas, 2)
  })
})

describe("getMemberDayDeliveries — drill-down con scope de roster propio", () => {
  beforeEach(async () => {
    await seedUser("sup", "sup@grupokelsoft.com")
    await seedUser("other-sup", "other@grupokelsoft.com")
    await seedUser("u-juan", "juan.munoz@grupokelsoft.com")
    await seedPerson("juan.munoz", "Juan Muñoz", "juan.munoz@grupokelsoft.com")
    await seedPerson("lucia.fernandez", "Lucía Fernández", "lucia.fernandez@grupokelsoft.com")
    await seedMember("m-juan", "sup", "Juan Muñoz", "juan.munoz")
    await seedMember("m-lucia", "sup", "Lucía Fernández", "lucia.fernandez")

    await upsertInitiative({ schemaId: "s1", name: "Init 1" })
    await upsertInitiative({ schemaId: "s2", name: "Init 2" })
    await upsertDelivery({ eventId: 31, schemaId: "s1", taskId: "t1", rpcUsername: "juan.munoz", rpcFullName: "Juan Muñoz", submittedAt: "2026-10-09T12:10:00.000Z", durationSeconds: "200", attemptNumber: 1 })
    await upsertDelivery({ eventId: 32, schemaId: "s1", taskId: "t1", rpcUsername: "juan.munoz", rpcFullName: "Juan Muñoz", submittedAt: "2026-10-09T12:12:00.000Z", durationSeconds: "150", attemptNumber: 2 })
    await upsertDelivery({ eventId: 33, schemaId: "s2", taskId: "t9", rpcUsername: "juan.munoz", submittedAt: "2026-10-09T13:00:00.000Z", durationSeconds: 50 })
  })

  it("devuelve las filas crudas matcheadas del miembro, ordenadas por submitted_at", async () => {
    const rows = await getMemberDayDeliveries("sup", DAY, "s1", "m-juan")
    assert.deepEqual(
      rows.map((r) => r.event_id),
      [31, 32],
    )
  })

  it("con schemaId null agrega todas las iniciativas", async () => {
    const rows = await getMemberDayDeliveries("sup", DAY, null, "m-juan")
    assert.equal(rows.length, 3)
  })

  it("miembro sin entregas devuelve vacío (no error)", async () => {
    const rows = await getMemberDayDeliveries("sup", DAY, null, "m-lucia")
    assert.deepEqual(rows, [])
  })

  it("miembro de otro roster → permitido (auditoría cross-célula)", async () => {
    const rows = await getMemberDayDeliveries("other-sup", DAY, null, "m-juan")
    assert.equal(rows.length, 3)
  })

  it("memberId inexistente → No autorizado", async () => {
    await assert.rejects(getMemberDayDeliveries("sup", DAY, null, "m-unknown"), /No autorizado/)
  })
})
