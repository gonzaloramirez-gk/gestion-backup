/**
 * Calendario unificado /pm/vacations — tab "Calendario". Offline: temp DB.
 *
 * Cubre: buildPeopleForceEntries con fan-out multi-miembro (una persona en 2
 * filas emite 1 entrada por fila, con ids únicos; single-tenant idéntico al
 * contrato histórico sin sufijo) y listUnifiedCalendar (roster global
 * etiquetado por célula ordenado por (célula es, nombre) + entries de todos
 * los tenants con fallback de célula a username).
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { insertMember, listMembers } from "@/lib/db/repos/members"
import { insertTimeOff } from "@/lib/db/repos/timeoff"
import { resetDb, testDb } from "./helpers/db"
import { daysFromNow } from "@/lib/domain/date"
import { buildPeopleForceEntries } from "@/lib/services/peopleforce"
import { listUnifiedCalendar } from "@/lib/services/timeoff"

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

async function seedPfLeave(input: {
  id: string
  personId: string
  memberId: string
  leaveType: string
  startsOn: string
  endsOn: string
}): Promise<void> {
  await db.execute({
    sql: "INSERT INTO peopleforce_leaves (id, person_id, member_id, leave_type, starts_on, ends_on, half_day, official, employee_email, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, 1, ?, ?, ?)",
    args: [
      input.id,
      input.personId,
      input.memberId,
      input.leaveType,
      input.startsOn,
      input.endsOn,
      "emp@grupokelsoft.com",
      "2026-09-01T12:00:00.000Z",
      "2026-09-01T12:00:00.000Z",
    ],
  })
}

describe("buildPeopleForceEntries — fan-out multi-miembro", () => {
  it("persona en 2 filas (2 células) emite 1 entrada por fila, con ids únicos y el mismo rango", async () => {
    await seedUser("user-ca", "sup-a", "M6")
    await seedUser("user-cb", "sup-b", "M9")
    // Mismo nombre en 2 tenants → misma persona global (id = canonical).
    const memberA = await insertMember("user-ca", { name: "Alex Lopez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const memberB = await insertMember("user-cb", { name: "Alex Lopez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    assert.ok(memberA.personId)
    assert.equal(memberA.personId, memberB.personId)

    const startsOn = daysFromNow(1)
    const endsOn = daysFromNow(2)
    await seedPfLeave({ id: "900", personId: memberA.personId, memberId: memberA.id, leaveType: "Vacaciones", startsOn, endsOn })

    const global = [...(await listMembers("user-ca")), ...(await listMembers("user-cb"))]
    const entries = await buildPeopleForceEntries(global, "2020-01-01", "2030-01-01")
    assert.equal(entries.length, 2)
    const byMember = new Map(entries.map((e) => [e.memberId, e]))
    assert.ok(byMember.has(memberA.id))
    assert.ok(byMember.has(memberB.id))
    for (const entry of entries) {
      assert.equal(entry.type, "license")
      assert.equal(entry.status, "approved")
      assert.equal(entry.source, "peopleforce")
      assert.equal(entry.note, "Vacaciones")
      assert.equal(entry.startDate, startsOn)
      assert.equal(entry.endDate, endsOn)
    }
    // Ids únicos por fila (sin colisiones entre filas del mismo leave).
    assert.equal(new Set(entries.map((e) => e.id)).size, 2)
  })

  it("single-tenant idéntico al contrato histórico (id pf-<id>, sin sufijo)", async () => {
    await seedUser("user-solo", "sup-solo", "M6")
    const member = await insertMember("user-solo", { name: "Sara Ruiz", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    assert.ok(member.personId)
    const startsOn = daysFromNow(1)
    const endsOn = daysFromNow(3)
    await seedPfLeave({ id: "901", personId: member.personId, memberId: member.id, leaveType: "Licencia", startsOn, endsOn })

    const entries = await buildPeopleForceEntries(await listMembers("user-solo"), "2020-01-01", "2030-01-01")
    assert.equal(entries.length, 1)
    const entry = entries[0]
    assert.equal(entry.id, "pf-901")
    assert.equal(entry.memberId, member.id)
    assert.equal(entry.type, "license")
    assert.equal(entry.status, "approved")
    assert.equal(entry.note, "Licencia")
    assert.equal(entry.source, "peopleforce")
    assert.equal(entry.startDate, startsOn)
    assert.equal(entry.endDate, endsOn)
  })
})

describe("listUnifiedCalendar — assemblador unificado", () => {
  it("ordena por (célula es, nombre) y concatena entries manuales + PF de 2 tenants", async () => {
    // Usernames en orden inverso al de células: el orden final lo mandan las células.
    await seedUser("user-ub", "b-sup", "M9")
    await seedUser("user-ua", "a-sup", "M6")
    const zoe = await insertMember("user-ub", { name: "Zoe Lopez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const ana = await insertMember("user-ua", { name: "Ana Gomez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const bruno = await insertMember("user-ua", { name: "Bruno Diaz", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    assert.ok(ana.personId)
    assert.ok(zoe.personId)

    const manualAna = await insertTimeOff("user-ua", { memberId: ana.id, startDate: "2026-09-10", endDate: "2026-09-11", type: "vacation" })
    const manualZoe = await insertTimeOff("user-ub", { memberId: zoe.id, startDate: "2026-09-12", endDate: "2026-09-12", type: "license" })
    await seedPfLeave({ id: "910", personId: ana.personId, memberId: ana.id, leaveType: "Vacaciones", startsOn: daysFromNow(1), endsOn: daysFromNow(2) })
    await seedPfLeave({ id: "911", personId: zoe.personId, memberId: zoe.id, leaveType: "Licencia", startsOn: daysFromNow(3), endsOn: daysFromNow(4) })

    const unified = await listUnifiedCalendar()

    assert.deepEqual(
      unified.members.map((m) => ({ name: m.name, celula: m.celula })),
      [
        { name: "Ana Gomez", celula: "M6" },
        { name: "Bruno Diaz", celula: "M6" },
        { name: "Zoe Lopez", celula: "M9" },
      ],
    )
    const entryIds = new Set(unified.entries.map((e) => e.id))
    assert.ok(entryIds.has(manualAna.id), "entry manual de M6 presente")
    assert.ok(entryIds.has(manualZoe.id), "entry manual de M9 presente")
    assert.ok(entryIds.has("pf-910"), "licencia PF de M6 presente")
    assert.ok(entryIds.has("pf-911"), "licencia PF de M9 presente")
    const pfAna = unified.entries.find((e) => e.id === "pf-910")
    assert.equal(pfAna?.memberId, ana.id)
    assert.ok(unified.members.some((m) => m.id === bruno.id), "miembro sin ausencias igual figura en el roster")
  })

  it("supervisor sin célula etiqueta sus miembros con su username", async () => {
    await seedUser("user-nocell", "sup-sin-celula", null)
    const member = await insertMember("user-nocell", { name: "Nora Vela", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    assert.ok(member.personId)

    const unified = await listUnifiedCalendar()

    assert.equal(unified.members.length, 1)
    assert.equal(unified.members[0].id, member.id)
    assert.equal(unified.members[0].celula, "sup-sin-celula")
    assert.deepEqual(unified.entries, [])
  })
})
