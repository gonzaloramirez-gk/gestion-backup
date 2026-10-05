/**
 * Historial de guardias read-only (T1/T7) — "Ver anteriores".
 *
 * Cubre: loader `getWeekendAssignmentsWithNamesInRange` (merge de
 * weekend_assignments + people.display_name, fallback al personId, y el flag
 * `isOnDuty` de la migración 060) y el agrupado puro
 * `buildGuardiasHistorialDays` (días core sáb/dom siempre, feriado pegado
 * solo con filas, dedupe por persona, usuarios vs supervisores y super de
 * guardia destacado). Read-only: ninguna función escribe en
 * weekend_assignments.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { buildGuardiasHistorialDays } from "@/lib/actions/guardias-board-core"
import {
  getWeekendAssignmentsInRange,
  getWeekendAssignmentsWithNamesInRange,
  upsertWeekendAssignment,
} from "@/lib/db/repos/weekend"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedPerson(id: string, displayName: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
    args: [id, id, displayName, new Date().toISOString()],
  })
}

const SAT = "2026-09-12"
const SUN = "2026-09-13"
const FRI = "2026-09-11"
const MON = "2026-09-14"

describe("getWeekendAssignmentsWithNamesInRange (read-only loader)", () => {
  it("mergea el display_name de people para cada asignación", async () => {
    await seedPerson("p1", "Ana Lopez")
    await seedPerson("p2", "Beto Diaz")
    await upsertWeekendAssignment(SAT, "p1", null)
    await upsertWeekendAssignment(SUN, "p2", null)
    await upsertWeekendAssignment(SUN, "p1", null)

    const rows = await getWeekendAssignmentsWithNamesInRange(SAT, SUN)

    assert.deepEqual(
      rows.map((row) => ({ date: row.date, personId: row.personId, displayName: row.displayName })),
      [
        { date: SAT, personId: "p1", displayName: "Ana Lopez" },
        { date: SUN, personId: "p1", displayName: "Ana Lopez" },
        { date: SUN, personId: "p2", displayName: "Beto Diaz" },
      ],
    )
  })

  it("conserva el flag isOnDuty (supervisor de guardia)", async () => {
    await seedPerson("sup", "Super Visor")
    await seedPerson("reg", "Regu Lar")
    await upsertWeekendAssignment(SAT, "sup", null, true)
    await upsertWeekendAssignment(SAT, "reg", null, false)

    const rows = await getWeekendAssignmentsWithNamesInRange(SAT, SAT)

    assert.deepEqual(
      rows.map((row) => ({ personId: row.personId, isOnDuty: row.isOnDuty })),
      [
        { personId: "reg", isOnDuty: false },
        { personId: "sup", isOnDuty: true },
      ],
    )
  })

  it("rango vacío → lista vacía sin tocar nada", async () => {
    assert.deepEqual(await getWeekendAssignmentsWithNamesInRange(SAT, SUN), [])
    assert.equal((await getWeekendAssignmentsInRange(FRI, MON)).length, 0)
  })
})

describe("buildGuardiasHistorialDays (agrupado puro)", () => {
  const rows = [
    { date: SAT, personId: "p1", displayName: "Ana Lopez" },
    { date: SUN, personId: "p2", displayName: "Beto Diaz" },
    { date: SUN, personId: "p1", displayName: "Ana Lopez" },
  ]

  it("finde normal: solo sáb/dom, usuarios ordenados por nombre", () => {
    const days = buildGuardiasHistorialDays(rows, SAT, SUN)
    assert.deepEqual(days.map((day) => day.date), [SAT, SUN])
    assert.deepEqual(days[0].users, [
      { personId: "p1", displayName: "Ana Lopez", onDuty: false },
    ])
    assert.deepEqual(days[1].users, [
      { personId: "p1", displayName: "Ana Lopez", onDuty: false },
      { personId: "p2", displayName: "Beto Diaz", onDuty: false },
    ])
    assert.deepEqual(days.map((day) => day.supervisors), [[], []])
  })

  it("día core sin asignaciones aparece vacío (no se omite)", () => {
    const days = buildGuardiasHistorialDays([], SAT, SUN)
    assert.deepEqual(days.map((day) => day.date), [SAT, SUN])
    assert.deepEqual(days.map((day) => day.users), [[], []])
    assert.deepEqual(days.map((day) => day.supervisors), [[], []])
  })

  it("feriado pegado (lunes) solo aparece si tiene asignaciones", () => {
    const withMonday = buildGuardiasHistorialDays(
      [...rows, { date: MON, personId: "p3", displayName: "Carla Ruiz" }],
      SAT,
      SUN,
    )
    assert.deepEqual(withMonday.map((day) => day.date), [SAT, SUN, MON])
    assert.deepEqual(withMonday[2].users, [
      { personId: "p3", displayName: "Carla Ruiz", onDuty: false },
    ])

    // Sin filas del lunes, la ventana vuelve a sáb/dom.
    assert.deepEqual(buildGuardiasHistorialDays(rows, SAT, SUN).map((d) => d.date), [SAT, SUN])
  })

  it("feriado pegado (viernes) se ordena cronológicamente antes del sábado", () => {
    const withFriday = buildGuardiasHistorialDays(
      [...rows, { date: FRI, personId: "p4", displayName: "Dora Sosa" }],
      SAT,
      SUN,
    )
    assert.deepEqual(withFriday.map((day) => day.date), [FRI, SAT, SUN])
  })

  it("separa usuarios de supervisores y marca el super de guardia", () => {
    const mixed = buildGuardiasHistorialDays(
      [
        { date: SAT, personId: "p1", displayName: "Ana Lopez" },
        { date: SAT, personId: "sup", displayName: "Zoe Sup", isOnDuty: true },
        { date: SAT, personId: "sup2", displayName: "Abel Sup" },
      ],
      SAT,
      SUN,
      (personId) => personId.startsWith("sup"),
    )
    assert.deepEqual(mixed[0].users, [
      { personId: "p1", displayName: "Ana Lopez", onDuty: false },
    ])
    // on-duty primero; el resto por nombre.
    assert.deepEqual(mixed[0].supervisors, [
      { personId: "sup", displayName: "Zoe Sup", onDuty: true },
      { personId: "sup2", displayName: "Abel Sup", onDuty: false },
    ])
  })

  it("sin clasificador los supervisores quedan como usuarios (default)", () => {
    const days = buildGuardiasHistorialDays(
      [{ date: SAT, personId: "sup", displayName: "Zoe Sup", isOnDuty: true }],
      SAT,
      SUN,
    )
    assert.deepEqual(days[0].supervisors, [])
    assert.deepEqual(days[0].users, [
      { personId: "sup", displayName: "Zoe Sup", onDuty: true },
    ])
  })

  it("fechas inválidas → lista vacía (nunca lanza)", () => {
    assert.deepEqual(buildGuardiasHistorialDays(rows, "nope", SUN), [])
  })
})

describe("read-only invariant", () => {
  it("el loader no modifica weekend_assignments", async () => {
    await seedPerson("p1", "Ana Lopez")
    await upsertWeekendAssignment(SAT, "p1", "sup")
    const before = await getWeekendAssignmentsInRange(FRI, MON)

    await getWeekendAssignmentsWithNamesInRange(FRI, MON)
    buildGuardiasHistorialDays(
      [{ date: SAT, personId: "p1", displayName: "Ana Lopez" }],
      SAT,
      SUN,
    )

    const after = await getWeekendAssignmentsInRange(FRI, MON)
    assert.equal(after.length, before.length)
    assert.equal(after[0].createdBy, before[0].createdBy)
  })
})
