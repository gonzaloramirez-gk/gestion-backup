/**
 * PeopleForce merge & timeline — RED suite (task 3.3). Offline: temp DB.
 *
 * Cubre el contrato de merge (D7): buildPeopleForceEntries devuelve TimeOffEntry
 * read-only con id `pf-<id>`, type `license`, status `approved`, note = PF
 * leave_type, source 'peopleforce', member-scoped y solo oficiales — y los
 * helpers puros del LeaveTimeline v2 (D8): packLanes (lane-packing sin solape)
 * y entriesForDay (popover día: quién/por qué).
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { insertMember, listMembers } from "@/lib/db/repos/members"
import { resetDb, testDb } from "./helpers/db"
import { buildPeopleForceEntries } from "@/lib/services/peopleforce"
import { addDays, todayISO } from "@/lib/domain/date"
import {
  addDaysISO,
  clipEntryToWeek,
  dayIndexInWeek,
  entriesForDay,
  mondayOfWeekISO,
  packLanes,
  weekEndISO,
  weekRangeLabel,
} from "@/lib/domain/timeline"
import type { TimeOffEntry } from "@/lib/domain"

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

async function seedMember(name: string, userId: string): Promise<{ personId: string; memberId: string }> {
  const member = await insertMember(userId, { name, role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
  assert.ok(member.personId)
  return { personId: member.personId, memberId: member.id }
}

async function seedPfLeave(input: {
  id: string
  personId: string
  memberId: string
  leaveType: string
  startsOn: string
  endsOn: string
  official?: number
  createdAt?: string
}): Promise<void> {
  await db.execute({
    sql: "INSERT INTO peopleforce_leaves (id, person_id, member_id, leave_type, starts_on, ends_on, half_day, official, employee_email, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)",
    args: [
      input.id,
      input.personId,
      input.memberId,
      input.leaveType,
      input.startsOn,
      input.endsOn,
      input.official ?? 1,
      "emp@grupokelsoft.com",
      input.createdAt ?? "2026-09-01T12:00:00.000Z",
      input.createdAt ?? "2026-09-01T12:00:00.000Z",
    ],
  })
}

describe("buildPeopleForceEntries — contrato de merge (D7)", () => {
  it("id pf-<id>, type license, status approved, note = leave_type, source peopleforce", async () => {
    await seedUser("user-m6", "m6", "M6")
    const veronica = await seedMember("Veronica Cedeno", "user-m6")
    // Fechas relativas a HOY: la ventana default del sync es −7d/+60d.
    const near = addDays(todayISO(), -1)
    await seedPfLeave({ id: "4620281", personId: veronica.personId, memberId: veronica.memberId, leaveType: "Turno médico o trámite rápido", startsOn: near, endsOn: near })

    const members = await listMembers("user-m6")
    assert.equal(members.length, 1)

    const entries = await buildPeopleForceEntries(members)
    assert.equal(entries.length, 1)
    const entry = entries[0]
    assert.equal(entry.id, "pf-4620281")
    assert.equal(entry.memberId, veronica.memberId)
    assert.equal(entry.type, "license")
    assert.equal(entry.status, "approved")
    assert.equal(entry.note, "Turno médico o trámite rápido")
    assert.equal(entry.source, "peopleforce")
    assert.equal(entry.startDate, near)
    assert.equal(entry.endDate, near)
  })

  it("solo licencias oficiales y solo de los members dados (person-scoped)", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedUser("user-pm", "pm6", "M6")
    const veronica = await seedMember("Veronica Cedeno", "user-m6")
    const juan = await seedMember("Juan Perez", "user-pm")
    const near = addDays(todayISO(), -1)
    const next = addDays(todayISO(), 2)
    await seedPfLeave({ id: "1", personId: veronica.personId, memberId: veronica.memberId, leaveType: "Licencia", startsOn: near, endsOn: near })
    // No oficial → nunca llega al merge.
    await seedPfLeave({ id: "2", personId: veronica.personId, memberId: veronica.memberId, leaveType: "Licencia", startsOn: next, endsOn: next, official: 0 })
    // De otra persona → fuera del scope de los members pasados.
    await seedPfLeave({ id: "3", personId: juan.personId, memberId: juan.memberId, leaveType: "Vacaciones", startsOn: next, endsOn: next })

    const members = await listMembers("user-m6")
    const entries = await buildPeopleForceEntries(members)
    assert.equal(entries.length, 1)
    assert.equal(entries[0].id, "pf-1")
  })

  it("ventana default del sync: filas fuera de −7d/+60d no entran", async () => {
    await seedUser("user-m6", "m6", "M6")
    const veronica = await seedMember("Veronica Cedeno", "user-m6")
    const near = addDays(todayISO(), -1)
    const old = addDays(todayISO(), -30)
    await seedPfLeave({ id: "in", personId: veronica.personId, memberId: veronica.memberId, leaveType: "Licencia", startsOn: near, endsOn: near })
    await seedPfLeave({ id: "old", personId: veronica.personId, memberId: veronica.memberId, leaveType: "Licencia", startsOn: old, endsOn: old })

    const entries = await buildPeopleForceEntries(await listMembers("user-m6"))
    assert.equal(entries.length, 1)
    assert.equal(entries[0].id, "pf-in")
  })
})

describe("packLanes — lane packing del LeaveTimeline v2 (D8)", () => {
  it("segmentos que NO solapan comparten la lane 0", () => {
    const lanes = packLanes([
      { startDay: 1, endDay: 3 },
      { startDay: 5, endDay: 7 },
      { startDay: 10, endDay: 12 },
    ])
    assert.deepEqual(lanes, [0, 0, 0])
  })

  it("segmentos que solapan reciben lanes distintas (greedy)", () => {
    const lanes = packLanes([
      { startDay: 1, endDay: 5 },
      { startDay: 3, endDay: 8 },
      { startDay: 6, endDay: 7 },
    ])
    assert.equal(lanes[0], 0)
    assert.equal(lanes[1], 1)
    // El tercero empieza el día 6: la lane 1 (que termina 8) solapa, la lane 0 terminó el 5 → vuelve a 0.
    assert.equal(lanes[2], 0)
    assert.equal(new Set(lanes).size, 2)
  })

  it("todos solapados → lanes 0..n-1 (una por barra)", () => {
    const lanes = packLanes([
      { startDay: 1, endDay: 10 },
      { startDay: 2, endDay: 10 },
      { startDay: 3, endDay: 10 },
    ])
    assert.deepEqual(lanes, [0, 1, 2])
  })
})

describe("entriesForDay — popover día quién/por qué (D8)", () => {
  it("devuelve las entradas que cubren el día ISO dado", () => {
    const entries: TimeOffEntry[] = [
      { id: "a", memberId: "m1", startDate: "2026-09-01", endDate: "2026-09-05", type: "vacation", status: "approved", createdAt: "2026-01-01" },
      { id: "b", memberId: "m2", startDate: "2026-09-05", endDate: "2026-09-10", type: "license", status: "approved", createdAt: "2026-01-01", note: "Turno médico" },
      { id: "c", memberId: "m3", startDate: "2026-09-20", endDate: "2026-09-21", type: "vacation", status: "approved", createdAt: "2026-01-01" },
    ]
    assert.deepEqual(entriesForDay(entries, "2026-09-05").map((e) => e.id), ["a", "b"])
    assert.deepEqual(entriesForDay(entries, "2026-09-06").map((e) => e.id), ["b"])
    assert.deepEqual(entriesForDay(entries, "2026-09-15"), [])
  })
})

describe("week helpers — LeaveTimeline semanal (lun a dom, aritmética UTC)", () => {
  it("mondayOfWeekISO: lunes se queda, resto vuelve al lunes (incluye cruce de mes/año)", () => {
    assert.equal(mondayOfWeekISO("2026-09-07"), "2026-09-07") // lunes
    assert.equal(mondayOfWeekISO("2026-09-09"), "2026-09-07") // miércoles
    assert.equal(mondayOfWeekISO("2026-09-13"), "2026-09-07") // domingo
    assert.equal(mondayOfWeekISO("2026-09-01"), "2026-08-31") // martes → lunes de agosto
    assert.equal(mondayOfWeekISO("2026-01-01"), "2025-12-29") // jueves → lunes del año previo
  })

  it("addDaysISO suma días calendario sin correrse por TZ (cruce de mes y negativo)", () => {
    assert.equal(addDaysISO("2026-09-07", 6), "2026-09-13")
    assert.equal(addDaysISO("2026-09-30", 1), "2026-10-01")
    assert.equal(addDaysISO("2026-09-07", -7), "2026-08-31")
    assert.equal(weekEndISO("2026-09-07"), "2026-09-13")
  })

  it("dayIndexInWeek: 0-based lunes 0 … domingo 6", () => {
    assert.equal(dayIndexInWeek("2026-09-07", "2026-09-07"), 0)
    assert.equal(dayIndexInWeek("2026-09-09", "2026-09-07"), 2)
    assert.equal(dayIndexInWeek("2026-09-13", "2026-09-07"), 6)
  })

  it("clipEntryToWeek: rango interno queda intacto en índices 1-based", () => {
    assert.deepEqual(
      clipEntryToWeek({ startDate: "2026-09-09", endDate: "2026-09-10" }, "2026-09-07"),
      { startDay: 3, endDay: 4 },
    )
  })

  it("clipEntryToWeek: recorta en ambos bordes de la semana", () => {
    assert.deepEqual(
      clipEntryToWeek({ startDate: "2026-09-01", endDate: "2026-09-09" }, "2026-09-07"),
      { startDay: 1, endDay: 3 },
    )
    assert.deepEqual(
      clipEntryToWeek({ startDate: "2026-09-12", endDate: "2026-09-30" }, "2026-09-07"),
      { startDay: 6, endDay: 7 },
    )
  })

  it("clipEntryToWeek: rango multi-semana cubre la semana entera (1..7)", () => {
    assert.deepEqual(
      clipEntryToWeek({ startDate: "2026-08-20", endDate: "2026-10-05" }, "2026-09-07"),
      { startDay: 1, endDay: 7 },
    )
  })

  it("clipEntryToWeek: ausencia de 1 día mapea a un solo índice", () => {
    assert.deepEqual(
      clipEntryToWeek({ startDate: "2026-09-07", endDate: "2026-09-07" }, "2026-09-07"),
      { startDay: 1, endDay: 1 },
    )
    assert.deepEqual(
      clipEntryToWeek({ startDate: "2026-09-13", endDate: "2026-09-13" }, "2026-09-07"),
      { startDay: 7, endDay: 7 },
    )
  })

  it("clipEntryToWeek: fuera de la semana (antes/después) devuelve null", () => {
    assert.equal(clipEntryToWeek({ startDate: "2026-08-25", endDate: "2026-09-06" }, "2026-09-07"), null)
    assert.equal(clipEntryToWeek({ startDate: "2026-09-14", endDate: "2026-09-20" }, "2026-09-07"), null)
  })

  it("weekRangeLabel: mismo mes y cruce de mes (formato licensesWeekRangeLabel)", () => {
    assert.equal(weekRangeLabel("2026-09-07"), "7–13 sep")
    assert.equal(weekRangeLabel("2026-09-28"), "28 sep – 4 oct")
  })
})