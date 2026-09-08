/**
 * PeopleForce sync — RED suite (task 2.1). Offline: temp DB (tests/helpers/db.ts),
 * injected fetch, frozen real fixture `tests/fixtures/peopleforce-leave-requests.json`.
 *
 * Covers: isOfficialLeave (ambos/uno/331174 — el state propio NO se consulta), normalizeLeaveRequests
 * (shape real del fixture: raíz `data[]`, entries[] por día con amount 0.0/1.0/2.0 y
 * starts_at/ends_at null), matching email→person→member (case-insensitive), fallback
 * canonical, unmatched (incluido borrado al matchear), ventana −7d/+60d con cleanup, day-marker 1x/día, fail-open sin
 * key y con error de fetch, time_off intocado (REQ-3), upsert idempotente por PF id,
 * borrado de filas in-window que pierden oficialidad, y el fixture real → TRES
 * oficiales (4654127/4706621/4620281) con solo Verónica matcheando.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { insertMember } from "@/lib/db/repos/members"
import { insertTimeOff } from "@/lib/db/repos/timeoff"
import { resetDb, testDb } from "./helpers/db"
import { daysFromNow } from "@/lib/domain/date"
import {
  isAuthorizedCronRequest,
  isOfficialLeave,
  normalizeLeaveRequests,
  refreshPeopleForceIfStale,
} from "@/lib/services/peopleforce"
import { getPeopleForceLeavesByRange, getPeopleForceMeta, listPeopleForceUnmatched } from "@/lib/db/repos/peopleforce"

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
    entries: Array<{ date: string; amount: string; starts_at: string | null; ends_at: string | null }>
    approvals: Array<{ state: string; assigned_to: { id: number; full_name: string } }>
  }>
}

type PfApproval = { state: string; assigned_to: { id: number; full_name: string } }

const APPROVED_BOTH: PfApproval[] = [
  { state: "approved", assigned_to: { id: 333408, full_name: "Lobello Sofía" } },
  { state: "approved", assigned_to: { id: 333401, full_name: "Lopez Sofía" } },
]
const ONLY_PAMELA: PfApproval[] = [{ state: "approved", assigned_to: { id: 331174, full_name: "Gomez Pamela" } }]

type ItemOverrides = {
  id: number
  employee: { id?: number; first_name: string; last_name: string; email: string }
  starts_on: string
  ends_on: string
  leave_type?: string
  state?: string
  entries?: Array<{ date: string; amount: string; starts_at: string | null; ends_at: string | null }>
  approvals?: PfApproval[]
}

function pfItem(o: ItemOverrides) {
  return {
    id: o.id,
    employee_id: o.employee.id ?? 1,
    leave_type_id: 1,
    leave_type: o.leave_type ?? "Vacaciones",
    state: o.state ?? "approved",
    amount: "1.0",
    hours: "8.0",
    tracking_time_in: "days",
    on_demand: false,
    starts_on: o.starts_on,
    ends_on: o.ends_on,
    comment: "",
    created_at: "2026-08-01T12:00:00.000Z",
    updated_at: "2026-08-01T12:00:00.000Z",
    attachment_url: null,
    attachments: [],
    employee: o.employee,
    entries: o.entries ?? [{ date: o.starts_on, amount: "1.0", starts_at: null, ends_at: null }],
    leave_type_policy: { name: o.leave_type ?? "Vacaciones", visibility: "public", activity_type: "not_working_paid" },
    approvals: o.approvals ?? APPROVED_BOTH,
  }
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

/** Member + persona auto-creada (canonical) con google_email seteado. */
async function seedPersonWithEmail(name: string, email: string, userId: string): Promise<{ personId: string; memberId: string }> {
  const member = await insertMember(userId, { name, role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
  assert.ok(member.personId, "insertMember debe auto-vincular la persona (cluster de 1)")
  await db.execute({ sql: "UPDATE people SET google_email = ? WHERE id = ?", args: [email, member.personId] })
  return { personId: member.personId, memberId: member.id }
}

function stubEnv(key: string, value: string | undefined): () => void {
  const prev = process.env[key]
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
  return () => {
    if (prev === undefined) delete process.env[key]
    else process.env[key] = prev
  }
}

describe("isOfficialLeave", () => {
  it("es oficial SOLO con 333408 Y 333401 approved (cualquier leave_type, cualquier state propio)", () => {
    assert.equal(isOfficialLeave(APPROVED_BOTH.map((a) => ({ id: a.assigned_to.id, state: a.state }))), true)
  })

  it("331174 (Pamela) NUNCA cuenta: solo Pamela aprobada → no oficial", () => {
    assert.equal(isOfficialLeave(ONLY_PAMELA.map((a) => ({ id: a.assigned_to.id, state: a.state }))), false)
  })

  it("falta 333408 o 333401 → no oficial", () => {
    const onlyLobello = [{ id: 333408, state: "approved" }]
    const onlyLopez = [{ id: 333401, state: "approved" }]
    assert.equal(isOfficialLeave(onlyLobello), false)
    assert.equal(isOfficialLeave(onlyLopez), false)
  })

  it("approval pending/rejected de un interno → no oficial", () => {
    const withPending = APPROVED_BOTH.map((a) => ({ id: a.assigned_to.id, state: a.state }))
    withPending[0] = { id: 333408, state: "pending" }
    assert.equal(isOfficialLeave(withPending), false)
  })

  it("el state propio del leave NO se consulta: ambos internos approved → oficial aunque el leave esté pending/withdrawn (casos reales 4654127/4706621 — Pamela pending, decisión 2026-09-08)", () => {
    const both = APPROVED_BOTH.map((a) => ({ id: a.assigned_to.id, state: a.state }))
    assert.equal(isOfficialLeave(both), true)
  })
})

describe("normalizeLeaveRequests", () => {
  it("lee la raíz real `data[]` y mapea id/email/nombre/leave_type/rango/estado", () => {
    const payload = {
      data: [
        pfItem({
          id: 1001,
          employee: { first_name: "Juan", last_name: "Perez", email: "juan.perez@grupokelsoft.com" },
          leave_type: "Vacaciones",
          starts_on: "2026-09-10",
          ends_on: "2026-09-12",
        }),
      ],
    }
    const normalized = normalizeLeaveRequests(payload)
    assert.equal(normalized.length, 1)
    const leave = normalized[0]
    assert.equal(leave.id, "1001")
    assert.equal(leave.employeeEmail, "juan.perez@grupokelsoft.com")
    assert.equal(leave.employeeName, "Juan Perez")
    assert.equal(leave.leaveType, "Vacaciones")
    assert.equal(leave.startsOn, "2026-09-10")
    assert.equal(leave.endsOn, "2026-09-12")
    assert.equal(leave.official, true)
  })

  it("half-day: entries sin starts_at/ends_at → null (shape real del fixture)", () => {
    const payload = {
      data: [
        pfItem({
          id: 1002,
          employee: { first_name: "Ana", last_name: "Lopez", email: "a@x.com" },
          starts_on: "2026-09-10",
          ends_on: "2026-09-10",
          entries: [{ date: "2026-09-10", amount: "2.0", starts_at: null, ends_at: null }],
        }),
      ],
    }
    assert.equal(normalizeLeaveRequests(payload)[0].halfDay, null)
  })

  it("half-day: entries con starts_at → morning; solo ends_at → afternoon", () => {
    const morning = normalizeLeaveRequests({
      data: [pfItem({ id: 1003, employee: { first_name: "A", last_name: "B", email: "a@x.com" }, starts_on: "2026-09-10", ends_on: "2026-09-10", entries: [{ date: "2026-09-10", amount: "0.5", starts_at: "2026-09-10T09:00:00Z", ends_at: null }] })],
    })[0]
    assert.equal(morning.halfDay, "morning")
    const afternoon = normalizeLeaveRequests({
      data: [pfItem({ id: 1004, employee: { first_name: "A", last_name: "B", email: "a@x.com" }, starts_on: "2026-09-10", ends_on: "2026-09-10", entries: [{ date: "2026-09-10", amount: "0.5", starts_at: null, ends_at: "2026-09-10T13:00:00Z" }] })],
    })[0]
    assert.equal(afternoon.halfDay, "afternoon")
  })

  it("no-official se marca official=false (state pending)", () => {
    const normalized = normalizeLeaveRequests({
      data: [pfItem({ id: 1005, employee: { first_name: "A", last_name: "B", email: "a@x.com" }, starts_on: "2026-09-10", ends_on: "2026-09-10", state: "pending", approvals: ONLY_PAMELA })],
    })
    assert.equal(normalized[0].official, false)
  })
})

describe("refreshPeopleForceIfStale — matching + almacenamiento", () => {
  it("matchea employee.email → google_email (case-insensitive) → person → member y persiste la licencia oficial", async () => {
    await seedUser("user-m6", "m6", "M6")
    const veronica = await seedPersonWithEmail("Veronica Cedeno", "Veronica.Cedeno@GrupoKelsoft.com", "user-m6")
    const restore = stubEnv("PEOPLEFORCE_API_KEY", "test-key")
    try {
      const result = await refreshPeopleForceIfStale({
        fetchJson: async () => ({
          data: [
            pfItem({
              id: 4620281,
              employee: { first_name: "Verónica", last_name: "Cedeño Sanchez", email: "veronica.cedeno@grupokelsoft.com" },
              leave_type: "Turno médico o trámite rápido",
              starts_on: "2026-09-02",
              ends_on: "2026-09-02",
            }),
          ],
        }),
      })
      assert.deepEqual(result, { fetched: true, matched: 1, unmatched: 0 })
      const rows = await getPeopleForceLeavesByRange("2026-01-01", "2027-01-01")
      assert.equal(rows.length, 1)
      assert.equal(rows[0].id, "4620281")
      assert.equal(rows[0].person_id, veronica.personId)
      assert.equal(rows[0].member_id, veronica.memberId)
      assert.equal(rows[0].leave_type, "Turno médico o trámite rápido")
      assert.equal(rows[0].official, 1)
    } finally {
      restore()
    }
  })

  it("email miss → fallback normalizePersonName → getPersonByCanonical", async () => {
    await seedUser("user-m6", "m6", "M6")
    // Sin google_email: el nombre "Juan Pérez" normaliza a "juan.perez" = canonical.
    const juan = await insertMember("user-m6", { name: "Juan Pérez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    assert.ok(juan.personId)
    const restore = stubEnv("PEOPLEFORCE_API_KEY", "test-key")
    try {
      const result = await refreshPeopleForceIfStale({
        fetchJson: async () => ({
          data: [
            pfItem({
              id: 2001,
              employee: { first_name: "Juan", last_name: "Perez", email: "otro.email@grupokelsoft.com" },
              starts_on: "2026-09-10",
              ends_on: "2026-09-10",
            }),
          ],
        }),
      })
      assert.deepEqual(result, { fetched: true, matched: 1, unmatched: 0 })
      const rows = await getPeopleForceLeavesByRange("2026-01-01", "2027-01-01")
      assert.equal(rows.length, 1)
      assert.equal(rows[0].person_id, juan.personId)
    } finally {
      restore()
    }
  })

  it("sin match → peopleforce_unmatched y el sync continúa (sin throw)", async () => {
    await seedUser("user-m6", "m6", "M6")
    const restore = stubEnv("PEOPLEFORCE_API_KEY", "test-key")
    try {
      const result = await refreshPeopleForceIfStale({
        fetchJson: async () => ({
          data: [
            pfItem({
              id: 3001,
              employee: { first_name: "Ghost", last_name: "User", email: "ghost@grupokelsoft.com" },
              starts_on: "2026-09-10",
              ends_on: "2026-09-10",
            }),
          ],
        }),
      })
      assert.deepEqual(result, { fetched: true, matched: 0, unmatched: 1 })
      const unmatched = await listPeopleForceUnmatched()
      assert.equal(unmatched.length, 1)
      assert.equal(unmatched[0].id, "3001")
      assert.equal(unmatched[0].employee_name, "Ghost User")
      assert.equal((await getPeopleForceLeavesByRange("2026-01-01", "2027-01-01")).length, 0)
    } finally {
      restore()
    }
  })

  it("solo se persisten oficiales; time_off queda INTACTO (REQ-3)", async () => {
    await seedUser("user-m6", "m6", "M6")
    const veronica = await seedPersonWithEmail("Veronica Cedeno", "veronica.cedeno@grupokelsoft.com", "user-m6")
    // Manual time_off pre-existente que el sync no debe tocar.
    await insertTimeOff("user-m6", { memberId: veronica.memberId, startDate: "2026-09-05", endDate: "2026-09-06", type: "vacation" })
    const restore = stubEnv("PEOPLEFORCE_API_KEY", "test-key")
    try {
      const result = await refreshPeopleForceIfStale({
        fetchJson: async () => ({
          data: [
            pfItem({
              id: 4001,
              employee: { first_name: "Verónica", last_name: "Cedeño Sanchez", email: "veronica.cedeno@grupokelsoft.com" },
              starts_on: "2026-09-02",
              ends_on: "2026-09-02",
            }),
            // No oficial (solo Pamela) — no se persiste ni se reporta.
            pfItem({
              id: 4002,
              employee: { first_name: "Verónica", last_name: "Cedeño Sanchez", email: "veronica.cedeno@grupokelsoft.com" },
              starts_on: "2026-09-10",
              ends_on: "2026-09-10",
              approvals: ONLY_PAMELA,
            }),
          ],
        }),
      })
      assert.deepEqual(result, { fetched: true, matched: 1, unmatched: 0 })
      const rows = await getPeopleForceLeavesByRange("2026-01-01", "2027-01-01")
      assert.equal(rows.length, 1)
      assert.equal(rows[0].id, "4001")
      const manual = await db.execute("SELECT COUNT(*) AS n FROM time_off")
      assert.equal(Number((manual.rows[0] as unknown as { n: number }).n), 1)
    } finally {
      restore()
    }
  })

  it("upsert idempotente por PF id (doble refresh force no duplica)", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPersonWithEmail("Veronica Cedeno", "veronica.cedeno@grupokelsoft.com", "user-m6")
    const restore = stubEnv("PEOPLEFORCE_API_KEY", "test-key")
    try {
      const payload = {
        data: [
          pfItem({
            id: 5001,
            employee: { first_name: "Verónica", last_name: "Cedeño Sanchez", email: "veronica.cedeno@grupokelsoft.com" },
            starts_on: "2026-09-02",
            ends_on: "2026-09-02",
          }),
        ],
      }
      const first = await refreshPeopleForceIfStale({ fetchJson: async () => payload }, true)
      const second = await refreshPeopleForceIfStale({ fetchJson: async () => payload }, true)
      assert.deepEqual(first, { fetched: true, matched: 1, unmatched: 0 })
      assert.deepEqual(second, { fetched: true, matched: 1, unmatched: 0 })
      const rows = await getPeopleForceLeavesByRange("2026-01-01", "2027-01-01")
      assert.equal(rows.length, 1)
    } finally {
      restore()
    }
  })

  it("ventana −7d/+60d: starts más allá de +60d no se inserta; ends antes de −7d no se inserta", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPersonWithEmail("Veronica Cedeno", "veronica.cedeno@grupokelsoft.com", "user-m6")
    const from = daysFromNow(-7)
    const restore = stubEnv("PEOPLEFORCE_API_KEY", "test-key")
    try {
      const result = await refreshPeopleForceIfStale({
        fetchJson: async () => ({
          data: [
            // Dentro de la ventana → se guarda.
            pfItem({ id: 6001, employee: { first_name: "Verónica", last_name: "Cedeño Sanchez", email: "veronica.cedeno@grupokelsoft.com" }, starts_on: from, ends_on: from }),
            // Empieza DESPUÉS de +60d → no se inserta.
            pfItem({ id: 6002, employee: { first_name: "Verónica", last_name: "Cedeño Sanchez", email: "veronica.cedeno@grupokelsoft.com" }, starts_on: daysFromNow(61), ends_on: daysFromNow(62) }),
            // Termina ANTES de −7d → no se inserta.
            pfItem({ id: 6003, employee: { first_name: "Verónica", last_name: "Cedeño Sanchez", email: "veronica.cedeno@grupokelsoft.com" }, starts_on: daysFromNow(-20), ends_on: daysFromNow(-10) }),
          ],
        }),
      })
      assert.deepEqual(result, { fetched: true, matched: 1, unmatched: 0 })
      const rows = await getPeopleForceLeavesByRange("2020-01-01", "2030-01-01")
      assert.equal(rows.length, 1)
      assert.equal(rows[0].id, "6001")
    } finally {
      restore()
    }
  })

  it("cleanup: una fila que salió de la ventana se borra en el próximo sync", async () => {
    await seedUser("user-m6", "m6", "M6")
    const veronica = await seedPersonWithEmail("Veronica Cedeno", "veronica.cedeno@grupokelsoft.com", "user-m6")
    const from = daysFromNow(-7)
    const to = daysFromNow(60)
    // Fila vieja (ends < from) sembrada directo.
    await db.execute({
      sql: "INSERT INTO peopleforce_leaves (id, person_id, member_id, leave_type, starts_on, ends_on, half_day, official, employee_email, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, 1, ?, ?, ?)",
      args: ["old-1", veronica.personId, veronica.memberId, "Vacaciones", daysFromNow(-30), daysFromNow(-10), "v@grupokelsoft.com", new Date().toISOString(), new Date().toISOString()],
    })
    const restore = stubEnv("PEOPLEFORCE_API_KEY", "test-key")
    try {
      await refreshPeopleForceIfStale({
        fetchJson: async () => ({ data: [pfItem({ id: 7001, employee: { first_name: "Verónica", last_name: "Cedeño Sanchez", email: "veronica.cedeno@grupokelsoft.com" }, starts_on: from, ends_on: to })] }),
      })
      const rows = await getPeopleForceLeavesByRange("2020-01-01", "2030-01-01")
      assert.equal(rows.length, 1)
      assert.equal(rows[0].id, "7001")
      assert.equal(rows[0].starts_on, from)
    } finally {
      restore()
    }
  })

  it("cleanup: una fila in-window que deja de ser oficial se borra en el próximo sync", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPersonWithEmail("Veronica Cedeno", "veronica.cedeno@grupokelsoft.com", "user-m6")
    const from = daysFromNow(-7)
    const to = daysFromNow(60)
    const restore = stubEnv("PEOPLEFORCE_API_KEY", "test-key")
    try {
      const official = {
        data: [
          pfItem({ id: 9001, employee: { first_name: "Verónica", last_name: "Cedeño Sanchez", email: "veronica.cedeno@grupokelsoft.com" }, starts_on: from, ends_on: to }),
        ],
      }
      const first = await refreshPeopleForceIfStale({ fetchJson: async () => official }, true)
      assert.deepEqual(first, { fetched: true, matched: 1, unmatched: 0 })
      assert.equal((await getPeopleForceLeavesByRange("2020-01-01", "2030-01-01")).length, 1)
      // Segundo sync: el leave ya no viene (retirado) → la fila stale se borra.
      const second = await refreshPeopleForceIfStale({ fetchJson: async () => ({ data: [] }) }, true)
      assert.deepEqual(second, { fetched: true, matched: 0, unmatched: 0 })
      assert.equal((await getPeopleForceLeavesByRange("2020-01-01", "2030-01-01")).length, 0)
    } finally {
      restore()
    }
  })

  it("cleanup: un leave unmatched que luego matchea borra su fila de reporte", async () => {
    await seedUser("user-m6", "m6", "M6")
    const from = daysFromNow(-7)
    const to = daysFromNow(60)
    const restore = stubEnv("PEOPLEFORCE_API_KEY", "test-key")
    try {
      const payload = {
        data: [
          pfItem({ id: 9002, employee: { first_name: "Fantasma", last_name: "Nadie", email: "fantasma.nadie@grupokelsoft.com" }, starts_on: from, ends_on: to }),
        ],
      }
      const first = await refreshPeopleForceIfStale({ fetchJson: async () => payload }, true)
      assert.deepEqual(first, { fetched: true, matched: 0, unmatched: 1 })
      assert.equal((await listPeopleForceUnmatched()).length, 1)
      // Ahora la persona existe → el próximo sync la matchea y limpia el reporte.
      await seedPersonWithEmail("Fantasma Nadie", "fantasma.nadie@grupokelsoft.com", "user-m6")
      const second = await refreshPeopleForceIfStale({ fetchJson: async () => payload }, true)
      assert.deepEqual(second, { fetched: true, matched: 1, unmatched: 0 })
      assert.equal((await listPeopleForceUnmatched()).length, 0)
      const rows = await getPeopleForceLeavesByRange("2020-01-01", "2030-01-01")
      assert.equal(rows.length, 1)
      assert.equal(rows[0].id, "9002")
    } finally {
      restore()
    }
  })

  it("day-marker: segundo refresh del mismo día no fetchea (meta last_sync)", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPersonWithEmail("Veronica Cedeno", "veronica.cedeno@grupokelsoft.com", "user-m6")
    const restore = stubEnv("PEOPLEFORCE_API_KEY", "test-key")
    let calls = 0
    try {
      const payload = {
        data: [
          pfItem({
            id: 8001,
            employee: { first_name: "Verónica", last_name: "Cedeño Sanchez", email: "veronica.cedeno@grupokelsoft.com" },
            starts_on: "2026-09-02",
            ends_on: "2026-09-02",
          }),
        ],
      }
      const first = await refreshPeopleForceIfStale({ fetchJson: async () => { calls += 1; return payload } })
      const second = await refreshPeopleForceIfStale({ fetchJson: async () => { calls += 1; return payload } })
      assert.equal(first.fetched, true)
      assert.equal(second.fetched, false)
      assert.equal(calls, 1)
      assert.equal(await getPeopleForceMeta("last_sync"), daysFromNow(0))
    } finally {
      restore()
    }
  })

  it("fail-open sin PEOPLEFORCE_API_KEY: {fetched:false} sin throw y sin fetch", async () => {
    await seedUser("user-m6", "m6", "M6")
    const restore = stubEnv("PEOPLEFORCE_API_KEY", undefined)
    let calls = 0
    try {
      const result = await refreshPeopleForceIfStale({ fetchJson: async () => { calls += 1; return { data: [] } } })
      assert.deepEqual(result, { fetched: false, matched: 0, unmatched: 0 })
      assert.equal(calls, 0)
    } finally {
      restore()
    }
  })

  it("fail-open con error de fetch: {fetched:false} sin throw (sirve stale)", async () => {
    await seedUser("user-m6", "m6", "M6")
    const restore = stubEnv("PEOPLEFORCE_API_KEY", "test-key")
    try {
      const result = await refreshPeopleForceIfStale({
        fetchJson: async () => {
          throw new Error("network down")
        },
      })
      assert.deepEqual(result, { fetched: false, matched: 0, unmatched: 0 })
    } finally {
      restore()
    }
  })

  it("fixture real congelado: TRES oficiales (4654127 Franco Mudanza, 4706621 Bruno Estudio, 4620281 Verónica); solo Verónica matchea la persona testeada → matched 1, unmatched 2, se guarda 1", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPersonWithEmail("Veronica Cedeno", "veronica.cedeno@grupokelsoft.com", "user-m6")
    const restore = stubEnv("PEOPLEFORCE_API_KEY", "test-key")
    try {
      const result = await refreshPeopleForceIfStale({ fetchJson: async () => FIXTURE })
      assert.deepEqual(result, { fetched: true, matched: 1, unmatched: 2 })
      const rows = await getPeopleForceLeavesByRange("2020-01-01", "2030-01-01")
      assert.equal(rows.length, 1)
      assert.equal(rows[0].id, "4620281")
      assert.equal(rows[0].person_id, "veronica.cedeno")
      assert.equal(rows[0].leave_type, "Turno médico o trámite rápido")
      const unmatchedRows = await listPeopleForceUnmatched()
      const unmatchedIds = unmatchedRows.map((row) => row.id).sort()
      assert.deepEqual(unmatchedIds, ["4654127", "4706621"])
    } finally {
      restore()
    }
  })
})

describe("isAuthorizedCronRequest", () => {
  it("Bearer correcto + CRON_SECRET → autorizado", () => {
    const request = new Request("https://example.com/api/cron/peopleforce", {
      headers: { authorization: "Bearer s3cret" },
    })
    assert.equal(isAuthorizedCronRequest(request, "s3cret"), true)
  })

  it("x-cron-secret (patrón del repo) también autoriza", () => {
    const request = new Request("https://example.com/api/cron/peopleforce", {
      headers: { "x-cron-secret": "s3cret" },
    })
    assert.equal(isAuthorizedCronRequest(request, "s3cret"), true)
  })

  it("token incorrecto, sin header o sin secret → 401", () => {
    const wrong = new Request("https://example.com/api/cron/peopleforce", {
      headers: { authorization: "Bearer nope" },
    })
    assert.equal(isAuthorizedCronRequest(wrong, "s3cret"), false)
    const noHeader = new Request("https://example.com/api/cron/peopleforce")
    assert.equal(isAuthorizedCronRequest(noHeader, "s3cret"), false)
    assert.equal(isAuthorizedCronRequest(wrong, undefined), false)
  })
})