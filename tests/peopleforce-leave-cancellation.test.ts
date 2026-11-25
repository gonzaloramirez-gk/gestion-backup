/**
 * Desactivación manual de licencias PeopleForce (migration 107). Offline:
 * temp DB (tests/helpers/db.ts).
 *
 * Cubre: cancel → listOfficialOnDate excluye (no bloquea assignTasks/badges)
 * con la fila del espejo intacta; reactivate → vuelve a contar;
 * buildPeopleForceEntries marca deactivated (el calendario la muestra gris);
 * listLicensesWeek excluye desactivadas; el sync diario no pisa la
 * desactivación; y las vacaciones no son desactivables.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { Client } from "@libsql/client"

import { resetDb, testDb } from "./helpers/db"
import { todayISO } from "@/lib/domain/date"
import { isDeactivatablePfLeaveType } from "@/lib/domain/timeoff"
import {
  cancelPeopleForceLeave,
  getPeopleForceLeaveById,
  listCancelledPfLeaveIds,
  listOfficialOnDate,
  reactivatePeopleForceLeave,
  upsertPeopleForceLeaves,
} from "@/lib/db/repos/peopleforce"
import { getMemberByPersonGlobal } from "@/lib/db/repos/members"
import { insertMember } from "@/lib/db/repos/members"
import {
  buildPeopleForceEntries,
  listLicensesWeek,
  refreshPeopleForceIfStale,
} from "@/lib/services/peopleforce"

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

async function seedPersonWithEmail(
  name: string,
  email: string,
  userId: string,
): Promise<{ personId: string; memberId: string }> {
  const member = await insertMember(userId, {
    name,
    role: "",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt: "2026-01-01",
  })
  assert.ok(member.personId)
  await db.execute({ sql: "UPDATE people SET google_email = ? WHERE id = ?", args: [email, member.personId] })
  return { personId: member.personId, memberId: member.id }
}

async function seedLeave(
  id: string,
  personId: string,
  memberId: string,
  leaveType: string,
  startsOn: string,
  endsOn: string,
): Promise<void> {
  await upsertPeopleForceLeaves([
    {
      id,
      personId,
      memberId,
      leaveType,
      startsOn,
      endsOn,
      halfDay: null,
      employeeEmail: "emp@grupokelsoft.com",
      employeeName: "Emp",
      comment: "",
      approvals: [],
      attachments: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  ])
}

describe("cancel/reactivate de licencias PF", () => {
  it("cancel excluye de listOfficialOnDate con el espejo intacto; reactivate revierte", async () => {
    await seedUser("u1", "sup1", "Celula 6")
    const { personId, memberId } = await seedPersonWithEmail("Ana Perez", "ana.perez@grupokelsoft.com", "u1")
    const day = todayISO()
    await seedLeave("pf-1", personId, memberId, "Enfermedad", day, day)

    assert.equal((await listOfficialOnDate([personId], day)).length, 1)

    await cancelPeopleForceLeave({ pfId: "pf-1", cancelledBy: "u1" })
    assert.deepEqual(await listCancelledPfLeaveIds(), ["pf-1"])
    assert.equal((await listOfficialOnDate([personId], day)).length, 0)
    // El espejo sigue intacto (el sync no la reactiva).
    assert.ok(await getPeopleForceLeaveById("pf-1"))

    await reactivatePeopleForceLeave("pf-1")
    assert.deepEqual(await listCancelledPfLeaveIds(), [])
    assert.equal((await listOfficialOnDate([personId], day)).length, 1)
  })

  it("cancel es idempotente", async () => {
    await cancelPeopleForceLeave({ pfId: "x", cancelledBy: "u1" })
    await cancelPeopleForceLeave({ pfId: "x", cancelledBy: "u1" })
    assert.deepEqual(await listCancelledPfLeaveIds(), ["x"])
  })
})

describe("lecturas con desactivadas", () => {
  it("buildPeopleForceEntries marca deactivated sin ocultar la barra", async () => {
    await seedUser("u1", "sup1", "Celula 6")
    const { personId, memberId } = await seedPersonWithEmail("Ana Perez", "ana.perez@grupokelsoft.com", "u1")
    const day = todayISO()
    await seedLeave("pf-1", personId, memberId, "Enfermedad", day, day)

    const member = await getMemberByPersonGlobal(personId)
    assert.ok(member)
    const before = await buildPeopleForceEntries([member])
    assert.equal(before.length, 1)
    assert.equal(before[0].deactivated, false)

    await cancelPeopleForceLeave({ pfId: "pf-1", cancelledBy: "u1" })
    const after = await buildPeopleForceEntries([member])
    assert.equal(after.length, 1)
    assert.equal(after[0].deactivated, true)
  })

  it("listLicensesWeek excluye desactivadas del resumen", async () => {
    await seedUser("u1", "sup1", "Celula 6")
    const { personId, memberId } = await seedPersonWithEmail("Ana Perez", "ana.perez@grupokelsoft.com", "u1")
    const day = todayISO()
    await seedLeave("pf-1", personId, memberId, "Enfermedad", day, day)

    const monday = day
    const withLeave = (await listLicensesWeek(monday)).find((d) => d.date === day)
    assert.ok((withLeave?.leaves.length ?? 0) >= 1)

    await cancelPeopleForceLeave({ pfId: "pf-1", cancelledBy: "u1" })
    const withoutLeave = (await listLicensesWeek(monday)).find((d) => d.date === day)
    assert.equal(withoutLeave?.leaves.length ?? -1, 0)
  })
})

describe("sync respeta desactivaciones", () => {
  it("un refresh posterior no reactiva ni borra la desactivación", async () => {
    await seedUser("u1", "sup1", "Celula 6")
    await seedPersonWithEmail("Ana Perez", "ana.perez@grupokelsoft.com", "u1")
    const prev = process.env.PEOPLEFORCE_API_KEY
    process.env.PEOPLEFORCE_API_KEY = "test-key"
    try {
      const day = todayISO()
      const payload = {
        data: [
          {
            id: 9101,
            employee_id: 1,
            leave_type_id: 1,
            leave_type: "Enfermedad",
            state: "approved",
            amount: "1.0",
            hours: "8.0",
            tracking_time_in: "days",
            on_demand: false,
            starts_on: day,
            ends_on: day,
            comment: "",
            created_at: "2026-08-01T12:00:00.000Z",
            updated_at: "2026-08-01T12:00:00.000Z",
            attachment_url: null,
            attachments: [],
            employee: { first_name: "Ana", last_name: "Perez", email: "ana.perez@grupokelsoft.com" },
            entries: [{ date: day, amount: "1.0", starts_at: null, ends_at: null }],
            leave_type_policy: { name: "Enfermedad", visibility: "public", activity_type: "not_working_paid" },
            approvals: [
              { state: "approved", assigned_to: { id: 333408, full_name: "Lobello Sofía" } },
              { state: "approved", assigned_to: { id: 333401, full_name: "Lopez Sofía" } },
            ],
          },
        ],
        metadata: { pagination: { page: 1, pages: 1, count: 1, items: 1 } },
      }
      const first = await refreshPeopleForceIfStale({ fetchJson: async () => payload }, true)
      assert.deepEqual(first, { fetched: true, matched: 1, unmatched: 0 })

      await cancelPeopleForceLeave({ pfId: "9101", cancelledBy: "u1" })
      const second = await refreshPeopleForceIfStale({ fetchJson: async () => payload }, true)
      assert.deepEqual(second, { fetched: true, matched: 1, unmatched: 0 })
      // Sigue desactivada y la fila de cancelación sobrevivió al sync.
      assert.deepEqual(await listCancelledPfLeaveIds(), ["9101"])
      const rows = await db.execute({
        sql: "SELECT person_id AS p FROM peopleforce_leaves WHERE id = ?",
        args: ["9101"],
      })
      const personId = String((rows.rows[0] as unknown as { p: string }).p)
      assert.equal((await listOfficialOnDate([personId], day)).length, 0)
    } finally {
      if (prev === undefined) delete process.env.PEOPLEFORCE_API_KEY
      else process.env.PEOPLEFORCE_API_KEY = prev
    }
  })
})

describe("isDeactivatablePfLeaveType", () => {
  it("vacaciones no se desactivan; el resto sí", () => {
    assert.equal(isDeactivatablePfLeaveType("Vacaciones"), false)
    assert.equal(isDeactivatablePfLeaveType(" vacaciones "), false)
    assert.equal(isDeactivatablePfLeaveType("VACACIONES"), false)
    assert.equal(isDeactivatablePfLeaveType("Enfermedad"), true)
    assert.equal(isDeactivatablePfLeaveType("Licencia por estudio"), true)
    assert.equal(isDeactivatablePfLeaveType("Turno médico o trámite rápido"), true)
  })
})

/**
 * Regresión 2026-11-25: la desactivación se guardaba, pero el lector de
 * Supabase (`listOfficialOnDateDrizzle`) no la excluía y el badge "Licencia"
 * seguía apareciendo en producción. El test de arriba corre sobre libsql; este
 * tripwire cuida el camino que no se puede ejecutar offline (necesita Postgres).
 */
describe("paridad del filtro de desactivadas entre libsql y Supabase", () => {
  function functionBody(file: string, name: string): string {
    const source = readFileSync(join(process.cwd(), file), "utf8")
    const start = source.indexOf(`export async function ${name}`)
    assert.ok(start >= 0, `${name} no existe en ${file}`)
    const end = source.indexOf("\nexport ", start + 1)
    return source.slice(start, end === -1 ? undefined : end)
  }

  it("el lector de Supabase excluye peopleforce_leave_cancellations", () => {
    const body = functionBody("lib/db/repos/peopleforce-drizzle.ts", "listOfficialOnDateDrizzle")
    assert.match(body, /peopleforceLeaveCancellations/, "debe referenciar la tabla de bajas")
    assert.match(body, /notInArray/, "debe aplicar el NOT IN del repo libsql")
  })

  it("el lector libsql conserva el NOT IN (fuente de verdad)", () => {
    const body = functionBody("lib/db/repos/peopleforce.ts", "listOfficialOnDate")
    assert.match(body, /NOT IN \(SELECT pf_id FROM peopleforce_leave_cancellations\)/)
  })
})
