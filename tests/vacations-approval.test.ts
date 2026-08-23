/**
 * VR-7 — flujo de doble aprobación (integración): request → supervisor →
 * PM → approved. Cubre los 3 escenarios del spec + autorización:
 *   1. Flujo completo request → approveVacationSupervisor → approveVacationPm.
 *   2. Segundo supervisor de la misma célula: no-op (el primero cuenta, D9).
 *   3. Aprobación incompleta: solo supervisor (pending_pm) y solo PM
 *      (sigue sin aprobar — falta el supervisor).
 *   4. Autorización: supervisor de OTRA célula rechazado; PM no puede usar la
 *      acción de supervisor; supervisor no puede usar la acción de PM;
 *      fallback D9 (owner sin célula aprueba su propio roster).
 *   5. Rechazo con motivo (persiste, bloquea re-aprobación) y D10: edición
 *      post-aprobación resetea ambas aprobaciones (flujo service completo).
 *
 * Patrón vacations-race.test.ts: UN solo boot de DB + wipe con retry BUSY
 * entre tests (evita el kill del entorno bajo carga paralela).
 */
import { before, beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { setHolidayMeta } from "@/lib/db/repos/holidays"
import { getVacationRequest } from "@/lib/db/repos/vacations"
import {
  approveVacationPm,
  approveVacationSupervisor,
  cancelVacation,
  editVacation,
  rejectVacationPm,
  rejectVacationSupervisor,
  requestVacation,
} from "@/lib/services/vacations"
import { resetDb, testDb } from "./helpers/db"

let db: Client

const WIPE_STATEMENTS = [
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

/** Solicitud estándar de person-1 en Celula A (un bloque, enero 2027). */
async function seedRequest(): Promise<{ id: string }> {
  const request = await requestVacation("member-1", {
    memberId: "member-1",
    blocks: [{ startDate: "2027-01-04" }],
  })
  return { id: request.id }
}

/** Cantidad de notificaciones del pedido para una etapa (uniqueKey LIKE). */
async function countNotifications(requestId: string, stage: string): Promise<number> {
  const rows = await db.execute({
    sql: "SELECT COUNT(*) AS n FROM notifications WHERE unique_key LIKE ?",
    args: [`vacation:${requestId}:${stage}%`],
  })
  return Number((rows.rows[0] as unknown as { n: number }).n)
}

// ---------------------------------------------------------------------------
// VR-7 — flujo completo
// ---------------------------------------------------------------------------

describe("VR-7 — flujo completo de doble aprobación", () => {
  it("request → supervisor aprueba → PM aprueba → pedido approved", async () => {
    await seedCell("Celula A", ["member-1"])

    const request = await requestVacation("member-1", {
      memberId: "member-1",
      blocks: [{ startDate: "2027-01-04" }, { startDate: "2027-02-01" }],
    })
    assert.equal(request.status, "pending")
    assert.equal(request.statusSupervisor, "pending")
    assert.equal(request.statusPm, "pending")

    // Notificación de solicitud creada (bell supervisor + PM).
    assert.ok((await countNotifications(request.id, "requested")) > 0)

    const afterSup = await approveVacationSupervisor("user-gonza", request.id)
    assert.equal(afterSup.statusSupervisor, "approved")
    assert.equal(afterSup.statusPm, "pending")
    assert.equal(afterSup.status, "pending") // falta la PM

    const afterPm = await approveVacationPm("user-admin", request.id)
    assert.equal(afterPm.statusSupervisor, "approved")
    assert.equal(afterPm.statusPm, "approved")
    assert.equal(afterPm.status, "approved")

    // Notificaciones: requested y approved materializadas; rejected ausente.
    assert.ok((await countNotifications(request.id, "approved")) > 0)
    assert.equal(await countNotifications(request.id, "rejected"), 0)

    // El pedido persiste el estado final.
    const persisted = await getVacationRequest(request.id)
    assert.equal(persisted?.status, "approved")
  })
})

// ---------------------------------------------------------------------------
// VR-7 — varios supervisores: el primero cuenta, el resto no-op
// ---------------------------------------------------------------------------

describe("VR-7 — segundo supervisor de la misma célula es no-op", () => {
  it("el primer supervisor decide; el segundo no cambia nada (no-op)", async () => {
    await seedCell("Celula A", ["member-1"])
    await seedSupervisor("user-sup2", "sup2", "Celula A")
    const { id } = await seedRequest()

    const first = await approveVacationSupervisor("user-gonza", id)
    assert.equal(first.statusSupervisor, "approved")

    const second = await approveVacationSupervisor("user-sup2", id)
    assert.equal(second.statusSupervisor, "approved") // sigue approved
    assert.equal(second.statusPm, "pending")
    assert.equal(second.status, "pending") // falta la PM
    assert.equal(second.updatedAt, first.updatedAt) // no-op: no tocó la fila

    // El no-op no re-notifica (una sola fila requested, cero approved aún).
    assert.equal(await countNotifications(id, "requested"), 3) // gonza + sup2 + pm
    assert.equal(await countNotifications(id, "approved"), 0)
  })
})

// ---------------------------------------------------------------------------
// VR-7 — aprobación incompleta
// ---------------------------------------------------------------------------

describe("VR-7 — aprobación incompleta", () => {
  it("solo supervisor → el pedido sigue pending (falta la PM)", async () => {
    await seedCell("Celula A", ["member-1"])
    const { id } = await seedRequest()

    await approveVacationSupervisor("user-gonza", id)
    const persisted = await getVacationRequest(id)
    assert.equal(persisted?.statusSupervisor, "approved")
    assert.equal(persisted?.statusPm, "pending")
    assert.equal(persisted?.status, "pending")
  })

  it("solo PM (sin supervisor) → el pedido sigue sin aprobar", async () => {
    await seedCell("Celula A", ["member-1"])
    const { id } = await seedRequest()

    await approveVacationPm("user-admin", id)
    const persisted = await getVacationRequest(id)
    assert.equal(persisted?.statusPm, "approved")
    assert.equal(persisted?.statusSupervisor, "pending")
    assert.equal(persisted?.status, "pending") // falta el supervisor
  })
})

// ---------------------------------------------------------------------------
// VR-7 — autorización por célula y por rol
// ---------------------------------------------------------------------------

describe("VR-7 — autorización", () => {
  it("supervisor de OTRA célula no puede aprobar", async () => {
    await seedCell("Celula A", ["member-1"])
    await seedSupervisor("user-sup2", "sup2", "Celula B")
    const { id } = await seedRequest()

    await assert.rejects(
      () => approveVacationSupervisor("user-sup2", id),
      /No autorizado/,
    )
    const persisted = await getVacationRequest(id)
    assert.equal(persisted?.statusSupervisor, "pending")
  })

  it("el PM no puede usar la acción de supervisor", async () => {
    await seedCell("Celula A", ["member-1"])
    const { id } = await seedRequest()

    await assert.rejects(
      () => approveVacationSupervisor("user-admin", id),
      /No autorizado/,
    )
    await assert.rejects(
      () => rejectVacationSupervisor("user-admin", id),
      /No autorizado/,
    )
  })

  it("un supervisor no puede usar la acción de PM", async () => {
    await seedCell("Celula A", ["member-1"])
    const { id } = await seedRequest()

    await assert.rejects(
      () => approveVacationPm("user-gonza", id),
      /No autorizado/,
    )
    await assert.rejects(
      () => rejectVacationPm("user-gonza", id),
      /No autorizado/,
    )
  })

  it("fallback D9: owner sin célula aprueba su propio roster (caso legacy)", async () => {
    await seedCell(null, ["member-1"]) // gonza sin celula
    await seedSupervisor("user-sup2", "sup2", "Celula A")
    const { id } = await seedRequest() // celula del pedido = 'user-gonza' (fallback)

    const result = await approveVacationSupervisor("user-gonza", id)
    assert.equal(result.statusSupervisor, "approved")

    // Un supervisor con célula NO puede aprobar el pedido legacy.
    await assert.rejects(
      () => approveVacationSupervisor("user-sup2", id),
      /No autorizado/,
    )
  })
})

// ---------------------------------------------------------------------------
// VR-7 — rechazo
// ---------------------------------------------------------------------------

describe("VR-7 — rechazo con motivo", () => {
  it("el rechazo del supervisor persiste el motivo y bloquea la re-aprobación", async () => {
    await seedCell("Celula A", ["member-1"])
    const { id } = await seedRequest()

    const rejected = await rejectVacationSupervisor("user-gonza", id, "Coincide con otro compañero")
    assert.equal(rejected.statusSupervisor, "rejected")
    assert.equal(rejected.rejectionReason, "Coincide con otro compañero")
    assert.equal(rejected.status, "rejected")

    await assert.rejects(
      () => approveVacationSupervisor("user-gonza", id),
      /ya fue rechazado/,
    )
    assert.ok((await countNotifications(id, "rejected")) > 0)
  })

  it("el rechazo de la PM persiste el motivo", async () => {
    await seedCell("Celula A", ["member-1"])
    const { id } = await seedRequest()

    const rejected = await rejectVacationPm("user-admin", id, "Célula corta de gente en esa semana")
    assert.equal(rejected.statusPm, "rejected")
    assert.equal(rejected.rejectionReason, "Célula corta de gente en esa semana")
    assert.equal(rejected.status, "rejected")
  })
})

// ---------------------------------------------------------------------------
// D10 + VR-9 — edición/cancelación post-aprobación (flujo service completo)
// ---------------------------------------------------------------------------

describe("D10 — edición/cancelación post-aprobación", () => {
  it("pedido aprobado → editVacation resetea AMBAS aprobaciones a pending", async () => {
    await seedCell("Celula A", ["member-1"])
    const request = await requestVacation("member-1", {
      memberId: "member-1",
      blocks: [{ startDate: "2027-01-04" }],
    })
    await approveVacationSupervisor("user-gonza", request.id)
    await approveVacationPm("user-admin", request.id)
    assert.equal((await getVacationRequest(request.id))?.status, "approved")

    const edited = await editVacation("member-1", request.id, {
      memberId: "member-1",
      blocks: [{ startDate: "2027-03-01" }, { startDate: "2027-03-08" }],
    })
    assert.equal(edited.status, "pending") // re-aprobación
    assert.equal(edited.statusSupervisor, "pending")
    assert.equal(edited.statusPm, "pending")
    assert.equal(edited.blocks.length, 2)
    assert.equal(edited.blocks[0].startDate, "2027-03-01")
  })

  it("pedido aprobado → cancelVacation lo deja cancelled (≥30 días)", async () => {
    await seedCell("Celula A", ["member-1"])
    const request = await requestVacation("member-1", {
      memberId: "member-1",
      blocks: [{ startDate: "2027-01-04" }],
    })
    await approveVacationSupervisor("user-gonza", request.id)
    await approveVacationPm("user-admin", request.id)

    await cancelVacation("member-1", request.id)
    const persisted = await getVacationRequest(request.id)
    assert.equal(persisted?.status, "cancelled")
    assert.ok(persisted?.cancelledAt)
  })
})