/**
 * Justificaciones de inasistencia (migration 109) — repo + dominio puro.
 *
 * Cubre: crear, releer por member, bulk por set, re-justificar (nunca dos
 * activas: la previa queda voided) y anular. Sin red: temp-file libsql por
 * test vía tests/helpers/db.ts.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import {
  createAttendanceJustification,
  getActiveJustification,
  listActiveJustificationsByMembers,
  voidAttendanceJustification,
} from "@/lib/db/repos/attendance-justifications"
import {
  ATTENDANCE_JUSTIFICATION_TYPES,
  ATTENDANCE_JUSTIFICATION_TYPE_LABEL,
  isAttendanceJustificationType,
} from "@/lib/domain/attendance"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, 'hash', 'supervisor', 'Celula 5', ?)",
    args: [id, username, new Date().toISOString()],
  })
}

async function seedMember(id: string, userId: string, name: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO members (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at) VALUES (?, ?, NULL, ?, '', '#0a84ff', 'active', '2026-01-01', NULL, 30, NULL, '2026-01-01')",
    args: [id, userId, name],
  })
}

describe("attendance justification domain", () => {
  it("valida tipos y expone etiquetas para todos", () => {
    for (const type of ATTENDANCE_JUSTIFICATION_TYPES) {
      assert.equal(isAttendanceJustificationType(type), true)
      assert.ok(ATTENDANCE_JUSTIFICATION_TYPE_LABEL[type])
    }
    assert.equal(isAttendanceJustificationType("nope"), false)
    assert.equal(isAttendanceJustificationType(""), false)
    assert.equal(isAttendanceJustificationType(123), false)
  })
})

describe("attendance justification repo", () => {
  it("crea, relee y lista por set", async () => {
    await seedUser("u1", "sup1")
    await seedMember("m1", "u1", "Ana")
    await seedMember("m2", "u1", "Beto")

    await createAttendanceJustification({
      userId: "u1",
      memberId: "m1",
      date: "2026-10-19",
      type: "sickness",
      motive: "Certificado médico",
      authorUserId: "u1",
    })

    const single = await getActiveJustification("m1", "2026-10-19")
    assert.ok(single)
    assert.equal(single.type, "sickness")
    assert.equal(single.motive, "Certificado médico")

    // Otra fecha no matchea.
    assert.equal(await getActiveJustification("m1", "2026-10-18"), undefined)

    const bulk = await listActiveJustificationsByMembers(["m1", "m2"], "2026-10-19")
    assert.equal(bulk.size, 1)
    assert.equal(bulk.get("m1")?.motive, "Certificado médico")
    assert.equal(bulk.get("m2"), undefined)

    // Set vacío → Map vacío sin tocar la BD.
    assert.equal((await listActiveJustificationsByMembers([], "2026-10-19")).size, 0)
  })

  it("re-justificar anula la previa: nunca dos activas", async () => {
    await seedUser("u1", "sup1")
    await seedMember("m1", "u1", "Ana")

    const first = await createAttendanceJustification({
      userId: "u1",
      memberId: "m1",
      date: "2026-10-19",
      type: "license",
      motive: "Trámite",
      authorUserId: "u1",
    })
    const second = await createAttendanceJustification({
      userId: "u1",
      memberId: "m1",
      date: "2026-10-19",
      type: "vacation",
      motive: "Vacaciones aprobadas",
      authorUserId: "u1",
    })

    const rows = await db.execute({
      sql: "SELECT id, status FROM attendance_justifications WHERE member_id = 'm1' AND date = '2026-10-19' ORDER BY created_at ASC",
      args: [],
    })
    assert.equal(rows.rows.length, 2)
    const byId = new Map(rows.rows.map((row) => [String(row.id), String(row.status)]))
    assert.equal(byId.get(first.id), "voided")
    assert.equal(byId.get(second.id), "active")

    const active = await getActiveJustification("m1", "2026-10-19")
    assert.equal(active?.id, second.id)
    assert.equal(active?.type, "vacation")
  })

  it("anular deja la fila como voided y sin activa", async () => {
    await seedUser("u1", "sup1")
    await seedMember("m1", "u1", "Ana")

    await createAttendanceJustification({
      userId: "u1",
      memberId: "m1",
      date: "2026-10-19",
      type: "holiday",
      motive: "Feriado puente",
      authorUserId: "u1",
    })

    assert.equal(await voidAttendanceJustification("m1", "2026-10-19"), true)
    assert.equal(await getActiveJustification("m1", "2026-10-19"), undefined)
    // Segunda anulación: ya no hay activa.
    assert.equal(await voidAttendanceJustification("m1", "2026-10-19"), false)

    const rows = await db.execute({
      sql: "SELECT status, voided_at FROM attendance_justifications WHERE member_id = 'm1'",
      args: [],
    })
    assert.equal(rows.rows[0]?.status, "voided")
    assert.ok(rows.rows[0]?.voided_at)
  })
})
