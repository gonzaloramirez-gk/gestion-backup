/**
 * Vacaciones de SUPERVISORES (self-service, decisión con el usuario):
 *   1. El supervisor pide SUS PROPIAS vacaciones → status pending y los
 *      bloques persistidos con la corrección por feriado (carnaval 08/02 →
 *      10..16 con exclEnd 14, misma salvedad que el dominio de miembros).
 *   2. Un MIEMBRO no bloquea al supervisor: la célula de supervisores es un
 *      dominio aparte — el supervisor puede pedir una semana que ya tiene un
 *      miembro (y viceversa).
 *   3. OTRO supervisor de la MISMA célula sí bloquea: la colisión corre solo
 *      entre vacaciones de supervisores.
 *   4. maxBlocks: default 2 (pedir 3 semanas → error de máximo); con la
 *      config actualizada a 3 por la PM, el mismo pedido entra.
 *   5. Aprobación SOLO PM: el PM aprueba (idempotente), un supervisor no
 *      puede aprobar ni el suyo ni el ajeno ("No autorizado."), la PM cancela
 *      pedidos aprobados (idempotente) y aprobar un pedido cancelado falla.
 *   6. listSupervisorVacationsByUser filtra por usuario.
 *
 * Patrón vacations-supervisor-edit.test.ts: UN solo boot de DB + wipe con
 * retry BUSY entre tests (evita el kill del entorno bajo carga paralela).
 */
import { before, beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { setHolidayMeta } from "@/lib/db/repos/holidays"
import {
  getSupervisorVacationRequest,
  upsertSupervisorVacationConfig,
} from "@/lib/db/repos/supervisor-vacations"
import { requestVacation } from "@/lib/services/vacations"
import {
  approveSupervisorVacation,
  cancelSupervisorVacation,
  listSupervisorVacationsByUser,
  requestSupervisorVacation,
} from "@/lib/services/supervisor-vacations"
import { resetDb, testDb } from "./helpers/db"

let db: Client

const WIPE_STATEMENTS = [
  "DELETE FROM vacation_supervisor_blocks",
  "DELETE FROM vacation_supervisor_requests",
  "DELETE FROM vacation_supervisor_config",
  "DELETE FROM vacation_blocks",
  "DELETE FROM vacation_requests",
  "DELETE FROM notifications",
  "DELETE FROM members",
  "DELETE FROM people",
]

/** Wipe con retry por SQLITE_BUSY (el client abre conexión por transaction). */
async function wipeDb(): Promise<void> {
  for (const sql of WIPE_STATEMENTS) {
    for (let attempt = 0; ; attempt++) {
      try {
        await db.execute({ sql })
        break
      } catch (error) {
        const busy = error instanceof Error && error.message.includes("database is locked")
        if (busy && attempt < 20) {
          await new Promise((resolve) => setTimeout(resolve, 25))
          continue
        }
        throw error
      }
    }
  }
}

before(async () => {
  await resetDb()
  db = await testDb()
  // Cache de feriados "fresco" para que el service no toque la red.
  await setHolidayMeta("last_fetch", new Date().toISOString().slice(0, 10))
})

beforeEach(wipeDb)

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Célula del supervisor default (user-gonza) + members con persona global. */
async function seedCell(celula: string | null, memberIds: string[]): Promise<void> {
  await db.execute({
    sql: celula ? "UPDATE users SET celula = ? WHERE id = 'user-gonza'" : "UPDATE users SET celula = NULL WHERE id = 'user-gonza'",
    args: celula ? [celula] : [],
  })
  const now = new Date().toISOString()
  for (const id of memberIds) {
    await db.execute({
      sql: `INSERT INTO members
              (id, user_id, name, role, display_color, status, joined_at, notes,
               checkin_freq_days, last_checkin_at, next_checkin_at)
            VALUES (?, 'user-gonza', ?, 'Miembro', '#0a84ff', 'active', ?, NULL, 30, NULL, ?)`,
      args: [id, id, now, now],
    })
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
      args: [id, `persona.${id}`, `Persona ${id}`, now, `${id}@grupokelsoft.com`],
    })
    await db.execute({ sql: "UPDATE members SET person_id = ? WHERE id = ?", args: [id, id] })
  }
}

/** Supervisor extra (idempotente entre tests). */
async function seedSupervisor(id: string, username: string, celula: string | null): Promise<void> {
  await db.execute({
    sql: `INSERT INTO users (id, username, password_hash, role, celula, created_at)
          VALUES (?, ?, 'test-hash', 'supervisor', ?, ?)
          ON CONFLICT (id) DO UPDATE SET celula = excluded.celula`,
    args: [id, username, celula, new Date().toISOString()],
  })
}

/** Carnaval 2027 (lun 08/02 + mar 09/02) como feriados override, sin red. */
async function seedCarnival(): Promise<void> {
  await db.execute({
    sql: "INSERT OR IGNORE INTO holidays (date, name, type, source) VALUES (?, ?, 'feriado', 'override')",
    args: ["2027-02-08", "Carnaval"],
  })
  await db.execute({
    sql: "INSERT OR IGNORE INTO holidays (date, name, type, source) VALUES (?, ?, 'feriado', 'override')",
    args: ["2027-02-09", "Carnaval"],
  })
}

// ---------------------------------------------------------------------------
// Self-service del supervisor
// ---------------------------------------------------------------------------

describe("requestSupervisorVacation — el supervisor pide sus propias vacaciones", () => {
  it("persiste el pedido pending con la corrección por feriado (carnaval 10..16, exclEnd 14)", async () => {
    await seedCell("Celula A", [])
    await seedCarnival()

    const request = await requestSupervisorVacation("user-gonza", [{ startDate: "2027-02-08" }])

    assert.equal(request.status, "pending")
    assert.equal(request.userId, "user-gonza")
    assert.equal(request.celula, "Celula A")
    assert.equal(request.blocks.length, 1)
    assert.equal(request.blocks[0].startDate, "2027-02-10")
    assert.equal(request.blocks[0].endDate, "2027-02-16")
    assert.equal(request.blocks[0].exclEnd, "2027-02-14")
  })

  it("un MIEMBRO no bloquea al supervisor (dominios aparte, decisión con el usuario)", async () => {
    await seedCell("Celula A", ["member-1"])
    // El miembro ya tiene la semana del 15/02 en la misma célula.
    const memberRequest = await requestVacation("member-1", {
      memberId: "member-1",
      blocks: [{ startDate: "2027-02-15" }],
    })
    assert.equal(memberRequest.status, "pending")

    // El supervisor puede pedir la MISMA semana: los miembros no bloquean a
    // los supervisores ni son bloqueados por ellos.
    const request = await requestSupervisorVacation("user-gonza", [{ startDate: "2027-02-15" }])
    assert.equal(request.status, "pending")
  })

  it("OTRO supervisor de la misma célula sí bloquea (la colisión corre solo entre supervisores)", async () => {
    await seedCell("Celula A", [])
    await seedSupervisor("user-sup2", "sup2", "Celula A")
    const first = await requestSupervisorVacation("user-sup2", [{ startDate: "2027-02-15" }])
    assert.equal(first.status, "pending")

    await assert.rejects(
      () => requestSupervisorVacation("user-gonza", [{ startDate: "2027-02-15" }]),
      (error: unknown) => error instanceof Error && /ya tiene vacaciones|justo antes que vos/.test(error.message),
    )
  })

  it("maxBlocks default 2: pedir 3 semanas falla; con config a 3 (PM) el mismo pedido entra", async () => {
    await seedCell("Celula A", [])
    const threeWeeks = [
      { startDate: "2027-03-01" },
      { startDate: "2027-03-08" },
      { startDate: "2027-03-15" },
    ]

    await assert.rejects(
      () => requestSupervisorVacation("user-gonza", threeWeeks),
      /máximo/,
    )

    // La PM sube el máximo a 3 para este supervisor.
    await upsertSupervisorVacationConfig("user-gonza", { maxBlocks: 3, updatedBy: "user-admin" })
    const request = await requestSupervisorVacation("user-gonza", threeWeeks)
    assert.equal(request.status, "pending")
    assert.equal(request.blocks.length, 3)
  })
})

// ---------------------------------------------------------------------------
// Aprobación y cancelación SOLO PM
// ---------------------------------------------------------------------------

describe("approveSupervisorVacation / cancelSupervisorVacation — SOLO la PM decide", () => {
  it("la PM aprueba (idempotente) y un supervisor no puede aprobar ni el suyo ni el ajeno", async () => {
    await seedCell("Celula A", [])
    await seedSupervisor("user-sup2", "sup2", "Celula B")
    const request = await requestSupervisorVacation("user-gonza", [{ startDate: "2027-02-15" }])

    // Ni el propio supervisor ni otro pueden aprobar (no hay self-approval).
    await assert.rejects(
      () => approveSupervisorVacation("user-gonza", request.id),
      /No autorizado/,
    )
    await assert.rejects(
      () => approveSupervisorVacation("user-sup2", request.id),
      /No autorizado/,
    )
    const stillPending = await getSupervisorVacationRequest(request.id)
    assert.equal(stillPending?.status, "pending")

    // La PM aprueba; la segunda aprobación es no-op (idempotente).
    const approved = await approveSupervisorVacation("user-admin", request.id)
    assert.equal(approved.status, "approved")
    const again = await approveSupervisorVacation("user-admin", request.id)
    assert.equal(again.status, "approved")
  })

  it("la PM cancela un pedido APROBADO (idempotente) y aprobar un cancelado falla", async () => {
    await seedCell("Celula A", [])
    const request = await requestSupervisorVacation("user-gonza", [{ startDate: "2027-02-15" }])
    await approveSupervisorVacation("user-admin", request.id)
    assert.equal((await getSupervisorVacationRequest(request.id))?.status, "approved")

    await cancelSupervisorVacation("user-admin", request.id)
    const cancelled = await getSupervisorVacationRequest(request.id)
    assert.equal(cancelled?.status, "cancelled")
    assert.ok(cancelled?.cancelledAt)

    // Idempotente: la segunda cancelación no cambia nada (sin throw).
    await cancelSupervisorVacation("user-admin", request.id)

    // Aprobar un pedido cancelado es imposible.
    await assert.rejects(
      () => approveSupervisorVacation("user-admin", request.id),
      /cancelado/,
    )
  })

  it("un supervisor no puede cancelar (No autorizado) y nada cambia", async () => {
    await seedCell("Celula A", [])
    const request = await requestSupervisorVacation("user-gonza", [{ startDate: "2027-02-15" }])

    await assert.rejects(
      () => cancelSupervisorVacation("user-gonza", request.id),
      /No autorizado/,
    )
    const persisted = await getSupervisorVacationRequest(request.id)
    assert.equal(persisted?.status, "pending")
    assert.equal(persisted?.cancelledAt, null)
  })
})

// ---------------------------------------------------------------------------
// Listados
// ---------------------------------------------------------------------------

describe("listSupervisorVacationsByUser — filtra por usuario", () => {
  it("devuelve solo los pedidos del supervisor pedido", async () => {
    await seedCell("Celula A", [])
    await seedSupervisor("user-sup2", "sup2", "Celula B")
    const gonzaRequest = await requestSupervisorVacation("user-gonza", [{ startDate: "2027-02-15" }])
    const sup2Request = await requestSupervisorVacation("user-sup2", [{ startDate: "2027-03-01" }])

    const gonza = await listSupervisorVacationsByUser("user-gonza")
    assert.equal(gonza.length, 1)
    assert.equal(gonza[0].id, gonzaRequest.id)

    const sup2 = await listSupervisorVacationsByUser("user-sup2")
    assert.equal(sup2.length, 1)
    assert.equal(sup2[0].id, sup2Request.id)
  })
})