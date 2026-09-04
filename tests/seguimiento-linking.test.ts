/**
 * Seguimiento — vínculos manuales RPC → persona (migration 053).
 *
 * Patrón tests/seguimiento-matching.test.ts (node:test + temp-file libsql
 * por test vía tests/helpers/db.ts; el boot corre migrate(), así que la 053
 * se ejercita en cada test).
 *
 * Cubre: la precedencia manual sobre email/canónico (matchRpcUser y
 * preloadRpcMatches la consultan PRIMERO), el shrink del bucket sin
 * vincular + conteo en el reporte (buildDailyReport vía
 * getSupervisorDailyReport), el unlink que devuelve al bucket, y que el
 * vínculo NUNCA pisa people.google_email.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { getPersonByEmail, getPersonById } from "@/lib/db/repos/people"
import {
  deleteRpcPersonLink,
  getRpcPersonLink,
  normalizeRpcUsername,
  upsertRpcPersonLink,
} from "@/lib/db/repos/rpc-links"
import {
  getSupervisorDailyReport,
  matchRpcUser,
  preloadRpcMatches,
} from "@/lib/services/seguimiento"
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

async function seedBase(): Promise<void> {
  await seedUser("sup", "sup@grupokelsoft.com")
  await seedUser("u-juan", "juan.munoz@grupokelsoft.com")
  // Email exacto (auto vía email) + canónico sin email (auto vía canonical).
  await seedPerson("juan.munoz", "Juan Muñoz", "juan.munoz@grupokelsoft.com")
  await seedPerson("pedro.sosa", "Pedro Sosa", null)
  // Externos sin auto-match: `ext_agtempor` normaliza a `ext.agtempor`
  // (lejos del canónico de la persona) y sin email — bucket puro.
  await seedPerson("agustin.temporiti.wagner", "Agustín Temporiti Wagner", null)
  await seedPerson("mailen.cabero", "Mailén Cabero", null)
  await seedMember("m-juan", "sup", "Juan Muñoz", "juan.munoz")
  await seedMember("m-pedro", "sup", "Pedro Sosa", "pedro.sosa")
  await seedMember("m-agustin", "sup", "Agustín Temporiti Wagner", "agustin.temporiti.wagner")
  await seedMember("m-mailen", "sup", "Mailén Cabero", "mailen.cabero")

  await upsertInitiative({ schemaId: "s1", name: "Init 1" })
  await upsertDelivery({ eventId: 51, schemaId: "s1", taskId: "t1", rpcUsername: "juan.munoz", rpcFullName: "Juan Muñoz", submittedAt: NOON, durationSeconds: 100 })
  await upsertDelivery({ eventId: 52, schemaId: "s1", taskId: "t2", rpcUsername: "pedro.sosa", rpcFullName: "Pedro Sosa", submittedAt: NOON, durationSeconds: 100 })
  // Externos sin auto-match: el fullName de la RPC NO normaliza al canónico
  // de la persona (abreviado) y el username externo tampoco — bucket puro.
  // Es el caso real (`ext_agtempor` / `ext_macabero` en "Sin vincular").
  await upsertDelivery({ eventId: 53, schemaId: "s1", taskId: "t3", rpcUsername: "ext_agtempor", rpcFullName: "Agustin T.", submittedAt: NOON, durationSeconds: 100 })
  await upsertDelivery({ eventId: 54, schemaId: "s1", taskId: "t4", rpcUsername: "ext_macabero", rpcFullName: "Mailen C.", submittedAt: NOON, durationSeconds: 100 })
}

describe("rpc_person_links — repo (clave normalizada, upsert, delete)", () => {
  it("normaliza trim + lowercase y el upsert reasigna", async () => {
    assert.equal(normalizeRpcUsername("  Ext_AgTempor "), "ext_agtempor")
    await seedPerson("agustin.temporiti.wagner", "Agustín Temporiti Wagner", null)
    await seedPerson("mailen.cabero", "Mailén Cabero", null)
    await upsertRpcPersonLink("Ext_AgTempor", "agustin.temporiti.wagner", "sup")
    assert.equal((await getRpcPersonLink("ext_agtempor"))?.personId, "agustin.temporiti.wagner")
    assert.equal((await getRpcPersonLink("  EXT_AGTEMPOR "))?.personId, "agustin.temporiti.wagner")
    // Reasignar pisa el vínculo (un solo mapeo por username).
    await upsertRpcPersonLink("ext_agtempor", "mailen.cabero", "sup")
    assert.equal((await getRpcPersonLink("ext_agtempor"))?.personId, "mailen.cabero")
    await deleteRpcPersonLink("EXT_AGTEMPOR")
    assert.equal(await getRpcPersonLink("ext_agtempor"), undefined)
  })
})

describe("matchRpcUser — el vínculo manual prevalece sobre email y canónico", () => {
  beforeEach(seedBase)

  it("sin vínculo: ext_agtempor va al bucket", async () => {
    const match = await matchRpcUser("ext_agtempor", "Agustin T.")
    assert.equal(match.status, "unlinked")
  })

  it("con vínculo: matchea vía manual aunque el canónico no daría", async () => {
    await upsertRpcPersonLink("ext_agtempor", "agustin.temporiti.wagner", "sup")
    const match = await matchRpcUser("ext_agtempor", "Agustin T.")
    assert.equal(match.status, "matched")
    if (match.status === "matched") {
      assert.equal(match.personId, "agustin.temporiti.wagner")
      assert.equal(match.via, "manual")
    }
  })

  it("prevalece sobre el email exacto", async () => {
    // juan.munoz matchearía por email a juan.munoz; el manual lo redirige.
    await upsertRpcPersonLink("juan.munoz", "pedro.sosa", "sup")
    const match = await matchRpcUser("juan.munoz", "Juan Muñoz")
    assert.equal(match.status, "matched")
    if (match.status === "matched") {
      assert.equal(match.personId, "pedro.sosa")
      assert.equal(match.via, "manual")
    }
  })

  it("prevalece sobre el canónico", async () => {
    // pedro.sosa matchearía por canónico a pedro.sosa; el manual lo redirige.
    await upsertRpcPersonLink("pedro.sosa", "juan.munoz", "sup")
    const match = await matchRpcUser("pedro.sosa", "Pedro Sosa")
    assert.equal(match.status, "matched")
    if (match.status === "matched") {
      assert.equal(match.personId, "juan.munoz")
      assert.equal(match.via, "manual")
    }
  })

  it("la clave es case-insensitive", async () => {
    await upsertRpcPersonLink("ext_agtempor", "agustin.temporiti.wagner", "sup")
    const match = await matchRpcUser("EXT_AGTEMPOR", "Agustin T.")
    assert.equal(match.status, "matched")
    if (match.status === "matched") assert.equal(match.via, "manual")
  })
})

describe("preloadRpcMatches — el bulk respeta la precedencia manual", () => {
  beforeEach(seedBase)

  it("devuelve manual donde hay vínculo y automático donde no", async () => {
    await upsertRpcPersonLink("ext_agtempor", "agustin.temporiti.wagner", "sup")
    const bulk = await preloadRpcMatches([
      { rpcUsername: "juan.munoz", rpcFullName: "Juan Muñoz" },
      { rpcUsername: "pedro.sosa", rpcFullName: "Pedro Sosa" },
      { rpcUsername: "ext_agtempor", rpcFullName: "Agustin T." },
      { rpcUsername: "ext_macabero", rpcFullName: "Mailen C." },
    ])
    assert.equal(bulk.get("juan.munoz")?.via, "email")
    assert.equal(bulk.get("pedro.sosa")?.via, "canonical")
    const manual = bulk.get("ext_agtempor")
    assert.equal(manual?.status, "matched")
    if (manual?.status === "matched") {
      assert.equal(manual.personId, "agustin.temporiti.wagner")
      assert.equal(manual.via, "manual")
    }
    assert.equal(bulk.get("ext_macabero")?.status, "unlinked")
  })

  it("equivale al match fila por fila con vínculos", async () => {
    await upsertRpcPersonLink("juan.munoz", "pedro.sosa", "sup")
    await upsertRpcPersonLink("ext_agtempor", "agustin.temporiti.wagner", "sup")
    const inputs = [
      { rpcUsername: "juan.munoz", rpcFullName: "Juan Muñoz" },
      { rpcUsername: "ext_agtempor", rpcFullName: "Agustin T." },
      { rpcUsername: "ext_macabero", rpcFullName: "Mailen C." },
    ]
    const bulk = await preloadRpcMatches(inputs)
    for (const input of inputs) {
      const expected = await matchRpcUser(input.rpcUsername, input.rpcFullName)
      assert.deepEqual(bulk.get(input.rpcUsername.trim().toLowerCase()), expected)
    }
  })
})

describe("getSupervisorDailyReport — vincular achica el bucket y suma al ranking", () => {
  beforeEach(seedBase)

  it("base: 2 en el bucket (ext_agtempor + ext_macabero), juan y pedro rankeados", async () => {
    const report = await getSupervisorDailyReport("sup", DAY, "s1")
    assert.deepEqual(
      report.unlinked.map((u) => u.rpcUsername).sort(),
      ["ext_agtempor", "ext_macabero"],
    )
    assert.deepEqual(report.manualLinks, [])
    assert.ok(report.ranked.some((r) => r.stats.displayName === "Juan Muñoz"))
    assert.ok(report.ranked.some((r) => r.stats.displayName === "Pedro Sosa"))
    assert.ok(!report.ranked.some((r) => r.stats.displayName === "Agustín Temporiti Wagner"))
  })

  it("tras vincular: sale del bucket, entra al ranking y figura en manualLinks", async () => {
    await upsertRpcPersonLink("ext_agtempor", "agustin.temporiti.wagner", "sup")
    const report = await getSupervisorDailyReport("sup", DAY, "s1")
    assert.deepEqual(
      report.unlinked.map((u) => u.rpcUsername),
      ["ext_macabero"],
    )
    const agustin = report.ranked.find((r) => r.stats.displayName === "Agustín Temporiti Wagner")
    assert.ok(agustin)
    assert.equal(agustin.stats.tareas, 1)
    assert.deepEqual(
      report.manualLinks.map((l) => l.rpcUsername),
      ["ext_agtempor"],
    )
    assert.equal(report.manualLinks[0].personId, "agustin.temporiti.wagner")
    assert.equal(report.manualLinks[0].displayName, "Agustín Temporiti Wagner")
  })

  it("vinculados los 2: el bucket se vacía (la card desaparece con cero)", async () => {
    await upsertRpcPersonLink("ext_agtempor", "agustin.temporiti.wagner", "sup")
    await upsertRpcPersonLink("ext_macabero", "mailen.cabero", "sup")
    const report = await getSupervisorDailyReport("sup", DAY, "s1")
    assert.deepEqual(report.unlinked, [])
    assert.equal(report.manualLinks.length, 2)
    assert.equal(report.ranked.length, 4)
  })

  it("desvincular devuelve al bucket y limpia manualLinks", async () => {
    await upsertRpcPersonLink("ext_agtempor", "agustin.temporiti.wagner", "sup")
    await deleteRpcPersonLink("ext_agtempor")
    const report = await getSupervisorDailyReport("sup", DAY, "s1")
    assert.deepEqual(
      report.unlinked.map((u) => u.rpcUsername).sort(),
      ["ext_agtempor", "ext_macabero"],
    )
    assert.deepEqual(report.manualLinks, [])
    assert.ok(!report.ranked.some((r) => r.stats.displayName === "Agustín Temporiti Wagner"))
  })

  it("el vínculo NO pisa people.google_email (identidad intacta)", async () => {
    await upsertRpcPersonLink("ext_agtempor", "agustin.temporiti.wagner", "sup")
    const person = await getPersonById("agustin.temporiti.wagner")
    assert.equal(person?.googleEmail, null)
    // Y el email de juan sigue resolviendo a juan (sin contaminar).
    assert.equal((await getPersonByEmail("juan.munoz@grupokelsoft.com"))?.id, "juan.munoz")
  })
})
