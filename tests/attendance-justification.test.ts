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
  listActiveJustificationsByMembersAndDates,
  voidAttendanceJustification,
} from "@/lib/db/repos/attendance-justifications"
import {
  ATTENDANCE_JUSTIFICATION_TYPES,
  ATTENDANCE_JUSTIFICATION_TYPE_LABEL,
  isAttendanceJustificationType,
} from "@/lib/domain/attendance"
import { justifyPersonOnDate, unjustifyPersonOnDate } from "@/lib/services/attendance"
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

async function seedMember(id: string, userId: string, name: string, personId: string | null = null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO members (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at) VALUES (?, ?, ?, ?, '', '#0a84ff', 'active', '2026-01-01', NULL, 30, NULL, '2026-01-01')",
    args: [id, userId, personId, name],
  })
}

async function seedPerson(id: string, displayName: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
    args: [id, id, displayName, new Date().toISOString()],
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
      kind: "absence",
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
      kind: "absence",
      type: "license",
      motive: "Trámite",
      authorUserId: "u1",
    })
    const second = await createAttendanceJustification({
      userId: "u1",
      memberId: "m1",
      date: "2026-10-19",
      kind: "absence",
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
      kind: "absence",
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

  it("absence y late conviven: cada kind tiene su propia activa", async () => {
    await seedUser("u1", "sup1")
    await seedMember("m1", "u1", "Ana")

    await createAttendanceJustification({
      userId: "u1",
      memberId: "m1",
      date: "2026-10-19",
      kind: "absence",
      type: "sickness",
      motive: "Certificado",
      authorUserId: "u1",
    })
    await createAttendanceJustification({
      userId: "u1",
      memberId: "m1",
      date: "2026-10-19",
      kind: "late",
      type: null,
      motive: "Trámite médico",
      authorUserId: "u1",
    })

    const absence = await getActiveJustification("m1", "2026-10-19", "absence")
    const late = await getActiveJustification("m1", "2026-10-19", "late")
    assert.equal(absence?.motive, "Certificado")
    assert.equal(late?.motive, "Trámite médico")
    assert.equal(late?.type, null)

    // Anular el tardío no toca la inasistencia.
    assert.equal(await voidAttendanceJustification("m1", "2026-10-19", "late"), true)
    assert.equal(await getActiveJustification("m1", "2026-10-19", "late"), undefined)
    assert.ok(await getActiveJustification("m1", "2026-10-19", "absence"))
  })

  it("bulk por members y fechas indexa member+date", async () => {
    await seedUser("u1", "sup1")
    await seedMember("m1", "u1", "Ana")
    await seedMember("m2", "u1", "Beto")

    await createAttendanceJustification({
      userId: "u1",
      memberId: "m1",
      date: "2026-10-18",
      kind: "late",
      type: null,
      motive: "D18",
      authorUserId: "u1",
    })
    await createAttendanceJustification({
      userId: "u1",
      memberId: "m2",
      date: "2026-10-19",
      kind: "late",
      type: null,
      motive: "D19",
      authorUserId: "u1",
    })

    const map = await listActiveJustificationsByMembersAndDates(
      ["m1", "m2"],
      ["2026-10-18", "2026-10-19"],
      "late",
    )
    assert.equal(map.size, 2)
    assert.equal(map.get("m1\u00002026-10-18")?.motive, "D18")
    assert.equal(map.get("m2\u00002026-10-19")?.motive, "D19")
    // Sin kind tardío en esa fecha → vacío.
    assert.equal((await listActiveJustificationsByMembersAndDates(["m1"], ["2026-10-19"], "late")).size, 0)
  })
})

describe("registro histórico del empleado (employee_login_days)", () => {
  it("justificar un tardío excluye el día; anular lo restaura", async () => {
    await seedUser("u1", "sup1")
    await seedPerson("p1", "Ana Gomez")
    await seedMember("m1", "u1", "Ana Gomez", "p1")
    await db.execute({
      sql: "INSERT INTO employee_login_days (person_id, local_date, week_start, first_at, login_log_id, state, reason) VALUES (?, ?, ?, ?, ?, 'counted', NULL)",
      args: ["p1", "2026-10-19", "2026-10-19", "2026-10-19T13:00:00.000Z", "log-1"],
    })

    await justifyPersonOnDate("p1", "2026-10-19", "late", null, "Trámite médico", "u1")
    const after = await db.execute({
      sql: "SELECT state, reason FROM employee_login_days WHERE person_id='p1' AND local_date='2026-10-19'",
      args: [],
    })
    assert.equal(after.rows[0]?.state, "excluded")
    assert.equal(after.rows[0]?.reason, "justified-late")

    await unjustifyPersonOnDate("p1", "2026-10-19", "late")
    const restored = await db.execute({
      sql: "SELECT state, reason FROM employee_login_days WHERE person_id='p1' AND local_date='2026-10-19'",
      args: [],
    })
    assert.equal(restored.rows[0]?.state, "counted")
    assert.equal(restored.rows[0]?.reason, null)
  })

  it("justificar una inasistencia NO toca el registro histórico", async () => {
    await seedUser("u1", "sup1")
    await seedPerson("p1", "Ana Gomez")
    await seedMember("m1", "u1", "Ana Gomez", "p1")
    await db.execute({
      sql: "INSERT INTO employee_login_days (person_id, local_date, week_start, first_at, login_log_id, state, reason) VALUES (?, ?, ?, ?, ?, 'counted', NULL)",
      args: ["p1", "2026-10-19", "2026-10-19", "2026-10-19T13:00:00.000Z", "log-1"],
    })

    await justifyPersonOnDate("p1", "2026-10-19", "absence", "sickness", "Certificado", "u1")
    const row = await db.execute({
      sql: "SELECT state FROM employee_login_days WHERE person_id='p1' AND local_date='2026-10-19'",
      args: [],
    })
    assert.equal(row.rows[0]?.state, "counted")
  })
})
