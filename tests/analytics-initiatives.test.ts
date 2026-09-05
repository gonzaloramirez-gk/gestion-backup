/**
 * Analíticas de iniciativas (plataforma — Supabase): getInitiativeAnalytics.
 *
 * Patrón tests/seguimiento-matching.test.ts (node:test + temp-file libsql
 * por test vía tests/helpers/db.ts). Cubre: agrupación diaria (dedupe por
 * miembro/día con el mayor attempt), ventana cerrada [desde, hasta],
 * matching de miembros (email/canónico/manual + bucket sin vincular),
 * desglose por iniciativa (nombre del catálogo, fallback schema_id) y
 * rango vacío.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { upsertRpcPersonLink } from "@/lib/db/repos/rpc-links"
import { getInitiativeAnalytics } from "@/lib/services/analytics"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedPerson(canonical: string, displayName: string, email: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
    args: [canonical, canonical, displayName, new Date().toISOString(), email],
  })
}

const DAY0 = "2026-10-08"
const DAY1 = "2026-10-09"
const DAY2 = "2026-10-10"
const DAY3 = "2026-10-11"
const NOON1 = "2026-10-09T12:00:00.000Z" // 09:00 ART → art_date DAY1
const NOON2 = "2026-10-10T12:00:00.000Z" // 09:00 ART → art_date DAY2

describe("getInitiativeAnalytics — agrupación diaria y dedupe de intentos", () => {
  it("cuenta 1 por (miembro, task) por día; el mayor attempt gana; los extra son reintentos", async () => {
    await upsertInitiative({ schemaId: "s1", name: "Init 1" })
    // juan: 2 intentos de t1 → 1 entrega (gana 150s del intento 2), 1 reintento.
    await upsertDelivery({ eventId: 1, schemaId: "s1", taskId: "t1", rpcUsername: "juan.munoz", rpcFullName: "Juan Muñoz", submittedAt: "2026-10-09T12:10:00.000Z", durationSeconds: 200, attemptNumber: 1 })
    await upsertDelivery({ eventId: 2, schemaId: "s1", taskId: "t1", rpcUsername: "juan.munoz", rpcFullName: "Juan Muñoz", submittedAt: "2026-10-09T12:12:00.000Z", durationSeconds: 150, attemptNumber: 2 })
    // pedro: MISMA task el mismo día, otro miembro → cuenta aparte.
    await upsertDelivery({ eventId: 3, schemaId: "s1", taskId: "t1", rpcUsername: "pedro.sosa", rpcFullName: "Pedro Sosa", submittedAt: "2026-10-09T13:00:00.000Z", durationSeconds: 300, attemptNumber: 1 })
    // juan: otra task al día siguiente.
    await upsertDelivery({ eventId: 4, schemaId: "s1", taskId: "t2", rpcUsername: "juan.munoz", submittedAt: NOON2, durationSeconds: 60 })

    const result = await getInitiativeAnalytics(DAY1, DAY2)
    assert.deepEqual(
      result.daily.map((d) => d.date),
      [DAY1, DAY2],
    )
    assert.equal(result.daily[0].doneCount, 2)
    assert.equal(result.daily[0].retryCount, 1)
    assert.equal(result.daily[0].avgElapsedSeconds, 225) // (150 + 300) / 2 — gana el intento 2
    assert.equal(result.daily[1].doneCount, 1)
    assert.equal(result.daily[1].retryCount, 0)
    assert.equal(result.daily[1].avgElapsedSeconds, 60)
    assert.equal(result.totalDeliveries, 3)
  })

  it("la ventana es cerrada [desde, hasta]: fuera del rango no entra", async () => {
    await upsertInitiative({ schemaId: "s1", name: "Init 1" })
    await upsertDelivery({ eventId: 1, schemaId: "s1", taskId: "t0", rpcUsername: "juan.munoz", submittedAt: "2026-10-08T12:00:00.000Z", durationSeconds: 100 }) // DAY0
    await upsertDelivery({ eventId: 2, schemaId: "s1", taskId: "t1", rpcUsername: "juan.munoz", submittedAt: NOON1, durationSeconds: 100 }) // DAY1
    await upsertDelivery({ eventId: 3, schemaId: "s1", taskId: "t2", rpcUsername: "juan.munoz", submittedAt: "2026-10-11T12:00:00.000Z", durationSeconds: 100 }) // DAY3

    const result = await getInitiativeAnalytics(DAY1, DAY2)
    assert.deepEqual(
      result.daily.map((d) => d.date),
      [DAY1],
    )
    assert.equal(result.totalDeliveries, 1)
  })

  it("la misma task en días distintos cuenta dos veces (trabajo diario distinto)", async () => {
    await upsertInitiative({ schemaId: "s1", name: "Init 1" })
    await upsertDelivery({ eventId: 1, schemaId: "s1", taskId: "t1", rpcUsername: "juan.munoz", submittedAt: NOON1, durationSeconds: 100 })
    await upsertDelivery({ eventId: 2, schemaId: "s1", taskId: "t1", rpcUsername: "juan.munoz", submittedAt: NOON2, durationSeconds: 100 })

    const result = await getInitiativeAnalytics(DAY1, DAY2)
    assert.equal(result.totalDeliveries, 2)
    const juan = result.members.find((m) => m.rpcUsername === "juan.munoz")
    assert.equal(juan?.tasks, 2)
    assert.equal(juan?.daysActive, 2)
  })
})

describe("getInitiativeAnalytics — matching de miembros (pipeline de seguimiento)", () => {
  beforeEach(async () => {
    await seedPerson("juan.munoz", "Juan Muñoz", "juan.munoz@grupokelsoft.com")
    await seedPerson("pedro.sosa", "Pedro Sosa", null)
    await seedPerson("otra.persona", "Otra Persona", null)
    await upsertInitiative({ schemaId: "s1", name: "Init 1" })
    await upsertDelivery({ eventId: 1, schemaId: "s1", taskId: "t1", rpcUsername: "juan.munoz", rpcFullName: "Juan Patricio Muñoz", submittedAt: NOON1, durationSeconds: 100 })
    await upsertDelivery({ eventId: 2, schemaId: "s1", taskId: "t2", rpcUsername: "pedro.sosa", rpcFullName: "Pedro Sosa", submittedAt: NOON1, durationSeconds: 120 })
    await upsertDelivery({ eventId: 3, schemaId: "s1", taskId: "t3", rpcUsername: "manual.guy", rpcFullName: null, submittedAt: NOON1, durationSeconds: 140 })
    await upsertDelivery({ eventId: 4, schemaId: "s1", taskId: "t4", rpcUsername: "fantasma.perez", rpcFullName: "Fantasma Pérez", submittedAt: NOON1, durationSeconds: 160 })
    await upsertRpcPersonLink("manual.guy", "otra.persona", "sup")
  })

  it("matchea email, canónico y manual; lo demás queda sin vincular (visible)", async () => {
    const result = await getInitiativeAnalytics(DAY1, DAY1)
    assert.equal(result.members.length, 4)

    const juan = result.members.find((m) => m.rpcUsername === "juan.munoz")
    assert.equal(juan?.matchVia, "email")
    assert.equal(juan?.memberId, "juan.munoz")
    assert.equal(juan?.displayName, "Juan Muñoz")

    const pedro = result.members.find((m) => m.rpcUsername === "pedro.sosa")
    assert.equal(pedro?.matchVia, "canonical")
    assert.equal(pedro?.memberId, "pedro.sosa")

    const manual = result.members.find((m) => m.rpcUsername === "manual.guy")
    assert.equal(manual?.matchVia, "manual")
    assert.equal(manual?.memberId, "otra.persona")
    assert.equal(manual?.displayName, "Otra Persona")

    const fantasma = result.members.find((m) => m.rpcUsername === "fantasma.perez")
    assert.equal(fantasma?.matchVia, null)
    assert.equal(fantasma?.memberId, null)
    assert.equal(fantasma?.displayName, "Fantasma Pérez") // rpc_full_name de la fila
    assert.equal(fantasma?.email, "fantasma.perez@grupokelsoft.com")
    assert.equal(fantasma?.tasks, 1)
  })

  it("ordena por tareas desc y desempata por rpc_username", async () => {
    const result = await getInitiativeAnalytics(DAY1, DAY1)
    // Todos con 1 tarea → orden alfabético por username.
    assert.deepEqual(
      result.members.map((m) => m.rpcUsername),
      ["fantasma.perez", "juan.munoz", "manual.guy", "pedro.sosa"],
    )
  })
})

describe("getInitiativeAnalytics — desglose por iniciativa (schema_id)", () => {
  it("agrupa por schema_id con el nombre del catálogo (FK: toda entrega tiene fila en initiatives)", async () => {
    await upsertInitiative({ schemaId: "s1", name: "B Init" })
    await upsertInitiative({ schemaId: "s2", name: "A Init" })
    await upsertDelivery({ eventId: 1, schemaId: "s1", taskId: "t1", rpcUsername: "juan.munoz", submittedAt: NOON1, durationSeconds: 100 })
    await upsertDelivery({ eventId: 2, schemaId: "s1", taskId: "t1", rpcUsername: "juan.munoz", submittedAt: "2026-10-09T12:05:00.000Z", durationSeconds: 80, attemptNumber: 2 })
    await upsertDelivery({ eventId: 3, schemaId: "s2", taskId: "t9", rpcUsername: "juan.munoz", submittedAt: NOON1, durationSeconds: 300 })

    const result = await getInitiativeAnalytics(DAY1, DAY1)
    assert.deepEqual(
      result.byInitiative.map((b) => [b.schemaId, b.initiativeName, b.doneCount]),
      [
        // Ambas con 1 entrega → desempata por nombre: A Init, B Init.
        ["s2", "A Init", 1],
        ["s1", "B Init", 1],
      ],
    )
    assert.equal(result.byInitiative.find((b) => b.schemaId === "s1")?.retryCount, 1)
    assert.equal(result.totalDeliveries, 2)
  })

  it("con schemaId filtra entregas y desglose a esa iniciativa", async () => {
    await upsertInitiative({ schemaId: "s1", name: "Init 1" })
    await upsertInitiative({ schemaId: "s2", name: "Init 2" })
    await upsertDelivery({ eventId: 1, schemaId: "s1", taskId: "t1", rpcUsername: "juan.munoz", submittedAt: NOON1, durationSeconds: 100 })
    await upsertDelivery({ eventId: 2, schemaId: "s2", taskId: "t9", rpcUsername: "juan.munoz", submittedAt: NOON1, durationSeconds: 300 })

    const result = await getInitiativeAnalytics(DAY1, DAY1, "s1")
    assert.equal(result.schemaId, "s1")
    assert.equal(result.totalDeliveries, 1)
    assert.deepEqual(
      result.byInitiative.map((b) => b.schemaId),
      ["s1"],
    )
  })
})

describe("getInitiativeAnalytics — rango sin entregas", () => {
  it("devuelve series vacías y total 0 sin lanzar", async () => {
    const result = await getInitiativeAnalytics(DAY1, DAY1)
    assert.deepEqual(result.daily, [])
    assert.deepEqual(result.members, [])
    assert.deepEqual(result.byInitiative, [])
    assert.equal(result.totalDeliveries, 0)
    assert.equal(result.desde, DAY1)
    assert.equal(result.hasta, DAY1)
    assert.equal(result.schemaId, null)
  })
})
