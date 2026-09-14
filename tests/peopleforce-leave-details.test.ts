/**
 * PeopleForce leave details (migration 059) — offline suite: temp DB
 * (tests/helpers/db.ts) + frozen real fixture.
 *
 * Covers: migration 059 applies and the new columns roundtrip
 * (upsert→read with comment/approvals/attachments, UPDATE included),
 * normalizeLeaveRequests captures comment/approvals/attachments from the real
 * fixture shape, pfDetail reaches the merge entry with the COMPLETE approvals
 * array (Pamela included — filtering happens at display time), and the
 * per-celula officiality rule holds (Lopez + own celula supervisor).
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { insertMember, listMembers } from "@/lib/db/repos/members"
import { resetDb, testDb } from "./helpers/db"
import { buildPeopleForceEntries, isOfficialLeave, isOfficialLeaveForCelula, normalizeLeaveRequests } from "@/lib/services/peopleforce"
import { getPeopleForceLeavesByRange, upsertPeopleForceLeaves } from "@/lib/db/repos/peopleforce"

const FIXTURE = JSON.parse(
  readFileSync(join(process.cwd(), "tests", "fixtures", "peopleforce-leave-requests.json"), "utf8"),
) as {
  data: Array<{
    id: number
    employee: { first_name: string; last_name: string; email: string }
    leave_type: string
    state: string
    starts_on: string
    ends_on: string
    comment: string
    attachments: Array<{ filename: string; url: string; expires_at: string }>
    approvals: Array<{ state: string; assigned_to: { id: number; full_name: string } }>
  }>
}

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

describe("migration 059 — columnas de detalle PF", () => {
  it("aplica las 4 columnas (employee_name, comment, approvals_json, attachments_json)", async () => {
    const info = await db.execute("PRAGMA table_info(peopleforce_leaves)")
    const names = new Set(info.rows.map((row) => String((row as unknown as { name: string }).name)))
    for (const column of ["employee_name", "comment", "approvals_json", "attachments_json"]) {
      assert.ok(names.has(column), `falta la columna ${column}`)
    }
  })

  it("roundtrip upsert→read con comment/approvals/attachments (INSERT y UPDATE)", async () => {
    await seedUser("user-m6", "m6", "M6")
    const member = await insertMember("user-m6", { name: "Veronica Cedeno", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    assert.ok(member.personId)
    const approvals = [
      { id: 333408, fullName: "Lobello Sofía", state: "approved" },
      { id: 333401, fullName: "Lopez Sofía", state: "approved" },
      { id: 331174, fullName: "Gomez Pamela", state: "pending" },
    ]
    const attachments = [{ filename: "ORDEN HIERRO CEDENO.pdf", url: "https://example.com/a.pdf", expires_at: "2026-09-08T17:52:08.934Z" }]
    await upsertPeopleForceLeaves([
      {
        id: "4620281",
        personId: member.personId,
        memberId: member.id,
        leaveType: "Turno médico o trámite rápido",
        startsOn: "2026-09-02",
        endsOn: "2026-09-02",
        halfDay: null,
        employeeEmail: "veronica.cedeno@grupokelsoft.com",
        employeeName: "Verónica Cedeño Sanchez",
        comment: "Aplicación de Hierro intravenosa ",
        approvals,
        attachments,
        createdAt: "2026-08-19T13:45:22.763Z",
        updatedAt: "2026-08-21T15:12:03.469Z",
      },
    ])
    const rows = await getPeopleForceLeavesByRange("2020-01-01", "2030-01-01")
    assert.equal(rows.length, 1)
    assert.equal(rows[0].employee_name, "Verónica Cedeño Sanchez")
    assert.equal(rows[0].comment, "Aplicación de Hierro intravenosa ")
    assert.deepEqual(JSON.parse(rows[0].approvals_json), approvals)
    assert.deepEqual(JSON.parse(rows[0].attachments_json), attachments)

    // UPDATE por el mismo PF id: el detalle se pisa, no se duplica.
    await upsertPeopleForceLeaves([
      {
        id: "4620281",
        personId: member.personId,
        memberId: member.id,
        leaveType: "Turno médico o trámite rápido",
        startsOn: "2026-09-02",
        endsOn: "2026-09-02",
        halfDay: null,
        employeeEmail: "veronica.cedeno@grupokelsoft.com",
        employeeName: "Verónica Cedeño Sanchez",
        comment: "Comentario actualizado",
        approvals: approvals.slice(0, 2),
        attachments: [],
        createdAt: "2026-08-19T13:45:22.763Z",
        updatedAt: "2026-09-01T00:00:00.000Z",
      },
    ])
    const updated = await getPeopleForceLeavesByRange("2020-01-01", "2030-01-01")
    assert.equal(updated.length, 1)
    assert.equal(updated[0].comment, "Comentario actualizado")
    assert.deepEqual(JSON.parse(updated[0].approvals_json), approvals.slice(0, 2))
    assert.deepEqual(JSON.parse(updated[0].attachments_json), [])
  })
})

describe("normalizeLeaveRequests — captura del detalle real", () => {
  it("captura comment/approvals/attachments del item 4620281 (Verónica, oficial)", () => {
    const normalized = normalizeLeaveRequests(FIXTURE)
    const veronica = normalized.find((leave) => leave.id === "4620281")
    assert.ok(veronica)
    assert.equal(veronica.comment, "Aplicación de Hierro intravenosa ")
    assert.deepEqual(veronica.approvals, [
      { id: 333408, fullName: "Lobello Sofía", state: "approved" },
      { id: 333401, fullName: "Lopez Sofía", state: "approved" },
    ])
    assert.equal(veronica.attachments.length, 1)
    assert.equal(veronica.attachments[0].filename, "ORDEN HIERRO CEDENO.pdf")
    assert.ok(veronica.attachments[0].url.startsWith("https://grupokelsoft.peopleforce.io/"))
    assert.equal(veronica.attachments[0].expires_at, "2026-09-08T17:52:08.934Z")
    assert.equal(veronica.official, true)
  })

  it("preserva los saltos de línea del comment (\\r\\n) y attachments vacíos", () => {
    const normalized = normalizeLeaveRequests(FIXTURE)
    const daniela = normalized.find((leave) => leave.id === "4565584")
    assert.ok(daniela)
    assert.equal(daniela.comment, "Buen dia!\r\nEnvio la solicitud de los dias de vacaciones restantes. Gracias!")
    assert.deepEqual(daniela.attachments, [])
  })

  it("officiality rule (per-celula): item without Lopez or without a celula supervisor → official=false; Veronica (Lopez + Celula 6 supervisor) is official for Celula 6 only", () => {
    const normalized = normalizeLeaveRequests(FIXTURE)
    const alirio = normalized.find((leave) => leave.id === "4531867")
    assert.ok(alirio)
    assert.equal(alirio.official, false)
    assert.equal(isOfficialLeave(alirio.approvals), false)
    const veronica = normalized.find((leave) => leave.id === "4620281")
    assert.ok(veronica)
    assert.equal(veronica.official, true)
    assert.equal(isOfficialLeaveForCelula(veronica.approvals, "Celula 6"), true)
    assert.equal(isOfficialLeaveForCelula(veronica.approvals, "Celula 5"), false)
  })
})

describe("buildPeopleForceEntries — pfDetail en el merge", () => {
  it("rellena pfDetail desde las columnas 059 con el array de aprobaciones COMPLETO", async () => {
    await seedUser("user-m6", "m6", "M6")
    const member = await insertMember("user-m6", { name: "Veronica Cedeno", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    assert.ok(member.personId)
    await upsertPeopleForceLeaves([
      {
        id: "4620281",
        personId: member.personId,
        memberId: member.id,
        leaveType: "Turno médico o trámite rápido",
        startsOn: "2026-09-02",
        endsOn: "2026-09-02",
        halfDay: null,
        employeeEmail: "veronica.cedeno@grupokelsoft.com",
        employeeName: "Verónica Cedeño Sanchez",
        comment: "Aplicación de Hierro intravenosa ",
        approvals: [
          { id: 333408, fullName: "Lobello Sofía", state: "approved" },
          { id: 333401, fullName: "Lopez Sofía", state: "approved" },
          { id: 331174, fullName: "Gomez Pamela", state: "pending" },
        ],
        attachments: [{ filename: "ORDEN HIERRO CEDENO.pdf", url: "https://example.com/a.pdf", expires_at: "2026-09-08T17:52:08.934Z" }],
        createdAt: "2026-08-19T13:45:22.763Z",
        updatedAt: "2026-08-21T15:12:03.469Z",
      },
    ])

    const entries = await buildPeopleForceEntries(await listMembers("user-m6"), "2020-01-01", "2030-01-01")
    assert.equal(entries.length, 1)
    const entry = entries[0]
    assert.equal(entry.id, "pf-4620281")
    assert.ok(entry.pfDetail)
    assert.equal(entry.pfDetail.employeeName, "Verónica Cedeño Sanchez")
    assert.equal(entry.pfDetail.comment, "Aplicación de Hierro intravenosa ")
    // El espejo guarda TODO (Pamela incluida): el filtrado es al mostrar.
    assert.deepEqual(entry.pfDetail.approvals, [
      { id: 333408, name: "Lobello Sofía", state: "approved" },
      { id: 333401, name: "Lopez Sofía", state: "approved" },
      { id: 331174, name: "Gomez Pamela", state: "pending" },
    ])
    assert.deepEqual(entry.pfDetail.attachments, [{ filename: "ORDEN HIERRO CEDENO.pdf", url: "https://example.com/a.pdf" }])
  })

  it("filas no oficiales siguen fuera del merge (regla intacta)", async () => {
    await seedUser("user-m6", "m6", "M6")
    const member = await insertMember("user-m6", { name: "Veronica Cedeno", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    assert.ok(member.personId)
    await db.execute({
      sql: "INSERT INTO peopleforce_leaves (id, person_id, member_id, leave_type, starts_on, ends_on, half_day, official, employee_email, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?)",
      args: ["no-oficial", member.personId, member.id, "Licencia", "2026-09-02", "2026-09-02", "v@grupokelsoft.com", "2026-09-01T12:00:00.000Z", "2026-09-01T12:00:00.000Z"],
    })
    const entries = await buildPeopleForceEntries(await listMembers("user-m6"), "2020-01-01", "2030-01-01")
    assert.deepEqual(entries, [])
  })
})
