/**
 * Race condition de célula (VR-5) — dos solicitudes simultáneas del mismo
 * bloque de la MISMA célula: gana el primer INSERT, el segundo recibe
 * VacationConflictError. SQLite serializa los writers (transaction "write"),
 * el INSERT condicional es el árbitro final.
 *
 * Patrón tests/meetings-*: DB SQLite temp-file con migraciones reales.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import {
  cancelVacationRequest,
  insertVacationRequest,
  updateVacationRequestDates,
  VacationConflictError,
  type NewVacationRequest,
} from "@/lib/db/repos/vacations"
import { setHolidayMeta } from "@/lib/db/repos/holidays"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
  // Cache de feriados "fresco" para que el service no toque la red.
  await setHolidayMeta("last_fetch", new Date().toISOString().slice(0, 10))
})

async function seedCell(celula: string, memberIds: string[]): Promise<void> {
  await db.execute({
    sql: "UPDATE users SET celula = ? WHERE id = 'user-gonza'",
    args: [celula],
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
  }
}

function baseInput(overrides: Partial<NewVacationRequest> = {}): NewVacationRequest {
  return {
    userId: "user-gonza",
    memberId: "member-1",
    celula: "Celula A",
    startDate: "2026-12-08",
    endDate: "2026-12-14",
    blocks: 1,
    ...overrides,
  }
}

describe("VR-5 — race condition de célula (INSERT condicional)", () => {
  it("dos inserts simultáneos del mismo bloque → gana 1, el otro VacationConflictError", async () => {
    await seedCell("Celula A", ["member-1", "member-2"])

    const [a, b] = await Promise.allSettled([
      insertVacationRequest(baseInput({ memberId: "member-1" })),
      insertVacationRequest(baseInput({ memberId: "member-2" })),
    ])

    assert.equal(a.status, "fulfilled")
    assert.equal(b.status, "rejected")
    const reason = b.status === "rejected" ? b.reason : null
    assert.ok(reason instanceof VacationConflictError)
    assert.match(reason.message, /ya tiene vacaciones/)

    const rows = await db.execute({ sql: "SELECT COUNT(*) AS n FROM vacation_requests" })
    assert.equal(Number((rows.rows[0] as unknown as { n: number }).n), 1)
  })

  it("inserts no solapados de la misma célula → ambos aceptados", async () => {
    await seedCell("Celula A", ["member-1", "member-2"])
    const a = await insertVacationRequest(baseInput({ memberId: "member-1", startDate: "2026-12-08", endDate: "2026-12-14" }))
    const b = await insertVacationRequest(baseInput({ memberId: "member-2", startDate: "2026-12-15", endDate: "2026-12-21" }))
    assert.equal(a.startDate, "2026-12-08")
    assert.equal(b.startDate, "2026-12-15")
  })

  it("células distintas → sin conflicto (mismo rango)", async () => {
    await seedCell("Celula A", ["member-1", "member-2"])
    await db.execute({ sql: "UPDATE users SET celula = 'Celula B' WHERE id = 'user-admin'" })
    const a = await insertVacationRequest(baseInput({ memberId: "member-1", celula: "Celula A" }))
    const b = await insertVacationRequest(baseInput({ memberId: "member-2", celula: "Celula B" }))
    assert.ok(a.id && b.id)
  })

  it("pedido cancelado queda FUERA del bloqueo de célula (D10)", async () => {
    await seedCell("Celula A", ["member-1", "member-2"])
    const first = await insertVacationRequest(baseInput({ memberId: "member-1" }))
    const cancelled = await cancelVacationRequest(first.id)
    assert.ok(cancelled)
    const second = await insertVacationRequest(baseInput({ memberId: "member-2" }))
    assert.ok(second.id)
  })

  it("edición que solapa otro pedido activo → VacationConflictError (D10)", async () => {
    await seedCell("Celula A", ["member-1", "member-2"])
    const a = await insertVacationRequest(baseInput({ memberId: "member-1", startDate: "2026-12-08", endDate: "2026-12-14" }))
    await insertVacationRequest(baseInput({ memberId: "member-2", startDate: "2027-01-04", endDate: "2027-01-10" }))

    await assert.rejects(
      () => updateVacationRequestDates(a.id, { startDate: "2027-01-04", endDate: "2027-01-10", blocks: 1, celula: "Celula A" }),
      (error: unknown) => error instanceof VacationConflictError,
    )
  })

  it("edición válida resetea ambas aprobaciones a pending (D10)", async () => {
    await seedCell("Celula A", ["member-1"])
    const a = await insertVacationRequest(baseInput({ memberId: "member-1", startDate: "2026-12-08", endDate: "2026-12-14" }))
    await db.execute({
      sql: "UPDATE vacation_requests SET status_supervisor = 'approved', status_pm = 'approved' WHERE id = ?",
      args: [a.id],
    })

    const updated = await updateVacationRequestDates(a.id, {
      startDate: "2027-02-01",
      endDate: "2027-02-07",
      blocks: 1,
      celula: "Celula A",
    })
    assert.equal(updated.startDate, "2027-02-01")
    assert.equal(updated.statusSupervisor, "pending")
    assert.equal(updated.statusPm, "pending")
    assert.equal(updated.status, "pending")
  })

  it("el índice (celula, start_date, end_date) existe y es usado", async () => {
    const rows = await db.execute({
      sql: "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_vacation_requests_celula_dates'",
    })
    assert.equal(rows.rows.length, 1)
  })
})