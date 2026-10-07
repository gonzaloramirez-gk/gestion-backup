/**
 * PeopleForce sync — suite (task 2.1 + per-celula rule 2026-09-14). Offline: temp DB (tests/helpers/db.ts),
 * injected fetch, frozen real fixture `tests/fixtures/peopleforce-leave-requests.json`.
 *
 * Covers: isOfficialLeaveForCelula (Lopez 333401 fixed + supervisor of the OWN celula; 331174 never
 * counts; leave state ignored), isOfficialLeave (legacy context-free wrapper: Lopez + any celula
 * supervisor), normalizeLeaveRequests (real fixture shape: root `data[]`, per-day entries[] with
 * amount 0.0/1.0/2.0 and null starts_at/ends_at), matching email→person→member (case-insensitive),
 * canonical fallback, unmatched (including cleanup on later match), window −7d/+60d with cleanup,
 * day-marker 1x/day, fail-open without key and on fetch error, time_off untouched (REQ-3), idempotent
 * upsert by PF id, removal of in-window rows that lose officiality, no silent drop (a Lopez-approved
 * leave always reaches matching/unmatched even when the celula supervisor is unknown), and the real
 * fixture → every Lopez-approved in-window leave is accounted (matched XOR unmatched).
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
  isLopezApproved,
  isOfficialLeave,
  isOfficialLeaveForCelula,
  normalizeLeaveRequests,
  refreshPeopleForceIfStale as refreshPeopleForce,
  supervisorIdForCelula,
} from "@/lib/services/peopleforce"
import type { PeopleForceDeps } from "@/lib/services/peopleforce"
import { getPeopleForceLeavesByRange, getPeopleForceMeta, listPeopleForceUnmatched } from "@/lib/db/repos/peopleforce"

/** Older focused fixtures omitted the documented v3 pagination envelope.
 * Model a complete one-page API response; preserve every behavioral assertion.
 * Integrity/partial-page tests call the unwrapped production service separately.
 */
function refreshPeopleForceIfStale(deps: PeopleForceDeps = {}, force = false) {
  if (!deps.fetchJson) return refreshPeopleForce(deps, force)
  const fetchJson = deps.fetchJson
  return refreshPeopleForce({ ...deps, fetchJson: async (url) => {
    const payload = await fetchJson(url)
    const root = payload as { data?: unknown[]; metadata?: unknown }
    if (!Array.isArray(root?.data) || root.metadata) return payload
    return { ...root, metadata: { pagination: { page: 1, pages: 1, count: root.data.length, items: root.data.length } } }
  } }, force)
}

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
/** Celula 5 style: own supervisor (Gonzalo Ramirez 709322) + fixed Lopez. */
const APPROVED_CELULA_5: PfApproval[] = [
  { state: "approved", assigned_to: { id: 709322, full_name: "Gonzalo Ramirez" } },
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

describe("isOfficialLeaveForCelula", () => {
  const toState = (list: PfApproval[]) => list.map((a) => ({ id: a.assigned_to.id, state: a.state }))

  it("official with Lopez + supervisor of the OWN celula (any leave_type, any own leave state)", () => {
    assert.equal(isOfficialLeaveForCelula(toState(APPROVED_BOTH), "Celula 6"), true)
    assert.equal(isOfficialLeaveForCelula(toState(APPROVED_CELULA_5), "Celula 5"), true)
  })

  it("another celula's supervisor does NOT count (Lobello+Lopez is not official in Celula 5)", () => {
    assert.equal(isOfficialLeaveForCelula(toState(APPROVED_BOTH), "Celula 5"), false)
    assert.equal(isOfficialLeaveForCelula(toState(APPROVED_CELULA_5), "Celula 6"), false)
  })

  it("331174 (Pamela) NEVER counts, even next to Lopez", () => {
    const pamelaPlusLopez = [
      ...ONLY_PAMELA.map((a) => ({ id: a.assigned_to.id, state: a.state })),
      { id: 333401, state: "approved" },
    ]
    assert.equal(isOfficialLeaveForCelula(pamelaPlusLopez, "Celula 6"), false)
    assert.equal(isOfficialLeave(ONLY_PAMELA.map((a) => ({ id: a.assigned_to.id, state: a.state }))), false)
  })

  it("unknown/null celula is never official (no silent match)", () => {
    assert.equal(isOfficialLeaveForCelula(toState(APPROVED_BOTH), "M6"), false)
    assert.equal(isOfficialLeaveForCelula(toState(APPROVED_BOTH), null), false)
    assert.equal(isOfficialLeaveForCelula(toState(APPROVED_BOTH), undefined), false)
  })

  it("missing Lopez or missing own supervisor → not official", () => {
    assert.equal(isOfficialLeaveForCelula([{ id: 333408, state: "approved" }], "Celula 6"), false)
    assert.equal(isOfficialLeaveForCelula([{ id: 333401, state: "approved" }], "Celula 6"), false)
  })

  it("pending/rejected of either internal approver → not official", () => {
    const withPending = toState(APPROVED_BOTH)
    withPending[0] = { id: 333408, state: "pending" }
    assert.equal(isOfficialLeaveForCelula(withPending, "Celula 6"), false)
  })

  it("the leave's own state is ignored: both internals approved → official even when pending (real cases 4654127/4706621 — Pamela pending, decision 2026-09-08)", () => {
    assert.equal(isOfficialLeaveForCelula(toState(APPROVED_BOTH), "Celula 6"), true)
  })
})

describe("isOfficialLeave (legacy context-free wrapper)", () => {
  it("official with Lopez + ANY celula supervisor (Lobello pair and Ramirez pair)", () => {
    assert.equal(isOfficialLeave(APPROVED_BOTH.map((a) => ({ id: a.assigned_to.id, state: a.state }))), true)
    assert.equal(isOfficialLeave(APPROVED_CELULA_5.map((a) => ({ id: a.assigned_to.id, state: a.state }))), true)
  })

  it("Lopez next to 331174 only → not official", () => {
    assert.equal(
      isOfficialLeave([
        { id: 331174, state: "approved" },
        { id: 333401, state: "approved" },
      ]),
      false,
    )
  })

  it("single approver → not official", () => {
    assert.equal(isOfficialLeave([{ id: 333408, state: "approved" }]), false)
    assert.equal(isOfficialLeave([{ id: 333401, state: "approved" }]), false)
  })
})

describe("isLopezApproved + supervisorIdForCelula", () => {
  it("cheap pre-filter: true whenever Lopez approved, regardless of the other approver", () => {
    assert.equal(isLopezApproved(APPROVED_BOTH.map((a) => ({ id: a.assigned_to.id, state: a.state }))), true)
    assert.equal(isLopezApproved(APPROVED_CELULA_5.map((a) => ({ id: a.assigned_to.id, state: a.state }))), true)
    assert.equal(isLopezApproved([{ id: 333401, state: "approved" }]), true)
    assert.equal(isLopezApproved(ONLY_PAMELA.map((a) => ({ id: a.assigned_to.id, state: a.state }))), false)
    assert.equal(isLopezApproved([{ id: 333401, state: "pending" }]), false)
  })

  it("celula → supervisor id mapping (seed-team-xlsx ownership)", () => {
    assert.equal(supervisorIdForCelula("Celula 1"), 333509)
    assert.equal(supervisorIdForCelula("Celula 2"), 333471)
    assert.equal(supervisorIdForCelula("Celula 3"), 333476)
    assert.equal(supervisorIdForCelula("Celula 4"), 333413)
    assert.equal(supervisorIdForCelula("Celula 5"), 709322)
    assert.equal(supervisorIdForCelula("Celula 6"), 333408)
    assert.equal(supervisorIdForCelula("Celula 7"), 333897)
    assert.equal(supervisorIdForCelula("M6"), undefined)
    assert.equal(supervisorIdForCelula(null), undefined)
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
    await seedUser("user-m6", "m6", "Celula 6")
    const veronica = await seedPersonWithEmail("Veronica Cedeno", "Veronica.Cedeno@GrupoKelsoft.com", "user-m6")
    const restore = stubEnv("PEOPLEFORCE_API_KEY", "test-key")
    try {
      const day = daysFromNow(0)
      const result = await refreshPeopleForceIfStale({
        fetchJson: async () => ({
          data: [
            pfItem({
              id: 4620281,
              employee: { first_name: "Verónica", last_name: "Cedeño Sanchez", email: "veronica.cedeno@grupokelsoft.com" },
              leave_type: "Turno médico o trámite rápido",
              starts_on: day,
              ends_on: day,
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
    await seedUser("user-m6", "m6", "Celula 6")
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
              starts_on: daysFromNow(0),
              ends_on: daysFromNow(0),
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
              starts_on: daysFromNow(0),
              ends_on: daysFromNow(0),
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
    await seedUser("user-m6", "m6", "Celula 6")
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
              starts_on: daysFromNow(0),
              ends_on: daysFromNow(0),
            }),
            // No oficial (solo Pamela) — no se persiste ni se reporta.
            pfItem({
              id: 4002,
              employee: { first_name: "Verónica", last_name: "Cedeño Sanchez", email: "veronica.cedeno@grupokelsoft.com" },
              starts_on: daysFromNow(1),
              ends_on: daysFromNow(1),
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
    await seedUser("user-m6", "m6", "Celula 6")
    await seedPersonWithEmail("Veronica Cedeno", "veronica.cedeno@grupokelsoft.com", "user-m6")
    const restore = stubEnv("PEOPLEFORCE_API_KEY", "test-key")
    try {
      const day = daysFromNow(0)
      const payload = {
        data: [
          pfItem({
            id: 5001,
            employee: { first_name: "Verónica", last_name: "Cedeño Sanchez", email: "veronica.cedeno@grupokelsoft.com" },
            starts_on: day,
            ends_on: day,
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
    await seedUser("user-m6", "m6", "Celula 6")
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
    await seedUser("user-m6", "m6", "Celula 6")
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
    await seedUser("user-m6", "m6", "Celula 6")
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
    await seedUser("user-m6", "m6", "Celula 6")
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
    await seedUser("user-m6", "m6", "Celula 6")
    await seedPersonWithEmail("Veronica Cedeno", "veronica.cedeno@grupokelsoft.com", "user-m6")
    const restore = stubEnv("PEOPLEFORCE_API_KEY", "test-key")
    let calls = 0
    try {
      const day = daysFromNow(0)
      const payload = {
        data: [
          pfItem({
            id: 8001,
            employee: { first_name: "Verónica", last_name: "Cedeño Sanchez", email: "veronica.cedeno@grupokelsoft.com" },
            starts_on: day,
            ends_on: day,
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

  it("cell-specific: Ramirez+Lopez persists in Celula 5 (even Enfermedad); Lobello+Lopez in Celula 5 is ignored without unmatched noise", async () => {
    await seedUser("user-c5", "c5", "Celula 5")
    await seedPersonWithEmail("Gonzalo Ramirez", "gonzalo.ramirez@grupokelsoft.com", "user-c5")
    const restore = stubEnv("PEOPLEFORCE_API_KEY", "test-key")
    try {
      const day = daysFromNow(2)
      const employee = { first_name: "Gonzalo", last_name: "Ramirez", email: "gonzalo.ramirez@grupokelsoft.com" }
      const result = await refreshPeopleForceIfStale({
        fetchJson: async () => ({
          data: [
            pfItem({ id: 4101, employee, leave_type: "Enfermedad", starts_on: day, ends_on: day, approvals: APPROVED_CELULA_5 }),
            // Own supervisor missing (Lobello runs Celula 6): matched but not official → skipped silently by cleanup.
            pfItem({ id: 4102, employee, starts_on: day, ends_on: day, approvals: APPROVED_BOTH }),
          ],
        }),
      })
      assert.deepEqual(result, { fetched: true, matched: 1, unmatched: 0 })
      const rows = await getPeopleForceLeavesByRange("2020-01-01", "2030-01-01")
      assert.equal(rows.length, 1)
      assert.equal(rows[0].id, "4101")
      assert.equal(rows[0].leave_type, "Enfermedad")
    } finally {
      restore()
    }
  })

  it("no silent drop: Lopez-approved leave without roster match lands in unmatched (old code dropped Ramirez+Lopez before matching)", async () => {
    await seedUser("user-c5", "c5", "Celula 5")
    const restore = stubEnv("PEOPLEFORCE_API_KEY", "test-key")
    try {
      const day = daysFromNow(2)
      const result = await refreshPeopleForceIfStale({
        fetchJson: async () => ({
          data: [
            pfItem({
              id: 4201,
              employee: { first_name: "Gonzalo", last_name: "Ramirez", email: "gonzalo.ramirez@grupokelsoft.com" },
              starts_on: day,
              ends_on: day,
              approvals: APPROVED_CELULA_5,
            }),
          ],
        }),
      })
      assert.deepEqual(result, { fetched: true, matched: 0, unmatched: 1 })
      const unmatched = await listPeopleForceUnmatched()
      assert.equal(unmatched.length, 1)
      assert.equal(unmatched[0].id, "4201")
    } finally {
      restore()
    }
  })

  it("unknown celula is never official: Lobello+Lopez under 'M6' stores nothing and reports nothing", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPersonWithEmail("Veronica Cedeno", "veronica.cedeno@grupokelsoft.com", "user-m6")
    const restore = stubEnv("PEOPLEFORCE_API_KEY", "test-key")
    try {
      const day = daysFromNow(2)
      const result = await refreshPeopleForceIfStale({
        fetchJson: async () => ({
          data: [
            pfItem({
              id: 4301,
              employee: { first_name: "Verónica", last_name: "Cedeño Sanchez", email: "veronica.cedeno@grupokelsoft.com" },
              starts_on: day,
              ends_on: day,
            }),
          ],
        }),
      })
      assert.deepEqual(result, { fetched: true, matched: 0, unmatched: 0 })
      assert.equal((await getPeopleForceLeavesByRange("2020-01-01", "2030-01-01")).length, 0)
    } finally {
      restore()
    }
  })

  it("frozen real fixture: every Lopez-approved in-window leave is accounted — matched XOR unmatched, never silently dropped", async () => {
    await seedUser("user-c6", "c6", "Celula 6")
    await seedPersonWithEmail("Veronica Cedeno", "veronica.cedeno@grupokelsoft.com", "user-c6")
    const restore = stubEnv("PEOPLEFORCE_API_KEY", "test-key")
    try {
      const from = daysFromNow(-7)
      const to = daysFromNow(60)
      const inWindow = (startsOn: string, endsOn: string): boolean => startsOn <= to && endsOn >= from
      const candidates = FIXTURE.data.filter(
        (item) =>
          inWindow(item.starts_on, item.ends_on) &&
          item.approvals.some((a) => a.assigned_to.id === 333401 && a.state === "approved"),
      )
      const result = await refreshPeopleForceIfStale({ fetchJson: async () => FIXTURE })
      assert.equal(result.fetched, true)
      // No silent drop: every Lopez-approved in-window leave is either stored or reported.
      assert.equal(result.matched + result.unmatched, candidates.length)
      // Only Veronica is rostered (Celula 6, Lobello+Lopez): she is stored iff her leave is in-window.
      const veronicaInWindow = candidates.some((item) => item.id === 4620281)
      const rows = await getPeopleForceLeavesByRange("2020-01-01", "2030-01-01")
      if (veronicaInWindow) {
        assert.equal(result.matched, 1)
        assert.equal(rows.length, 1)
        assert.equal(rows[0].id, "4620281")
        assert.equal(rows[0].person_id, "veronica.cedeno")
        assert.equal(rows[0].leave_type, "Turno médico o trámite rápido")
      } else {
        assert.equal(result.matched, 0)
        assert.equal(rows.length, 0)
      }
      // Headline real cases are never silently dropped: when in-window they are reported (no roster).
      const unmatchedIds = new Set((await listPeopleForceUnmatched()).map((row) => row.id))
      for (const id of [4654127, 4706621, 4698492]) {
        const item = FIXTURE.data.find((x) => x.id === id)
        if (item && inWindow(item.starts_on, item.ends_on)) {
          assert.ok(unmatchedIds.has(String(id)), `${id} must be reported as unmatched`)
        }
      }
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
