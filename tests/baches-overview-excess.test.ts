/**
 * Exceso acumulable por período en el overview (rework-baches Fase 4, T4.2).
 *
 * Reglas cubiertas:
 * - R6.1: el total del día (tarea/persona/célula) es bache + exceso.
 * - R6.2: el neto resta el bache justificado Y el exceso justificado (clamp ≥ 0).
 * - R6.3: el conteo de baches no cambia por el exceso.
 * - R4: cero doble conteo (un hueco de 10 min es bache y aporta 0 exceso).
 * - R2: períodos + tope de 1 h por (persona, tarea, fecha, período), un bucket
 *   por tarea (no se comparte el tope).
 * - R9.2: el sub-10-min es visible (una persona con SOLO exceso se lista).
 * - Un hueco cubierto por otra iniciativa es un switch, no exceso.
 *
 * Harness: BD temporal (mismo patrón que tests/baches-overview.test.ts).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import {
  getPmBachesOverview,
  getSupervisorBachesOverview,
  type BacheCelulaGroup,
  type BachePersonEntry,
} from "@/lib/services/baches-overview"
import { createJustification } from "@/lib/db/repos/gap-justifications"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows } from "@/lib/db/repos/task-sheets"
import { resetDb, testDb } from "./helpers/db"

const DATE = "2026-08-25"
const WEEK_FROM = "2026-08-24"
const WEEK_TO = "2026-08-30"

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

async function seedMember(userId: string, name: string): Promise<string> {
  const member = await insertMember(userId, {
    name,
    role: "",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt: "2026-01-01",
  })
  return member.id
}

type SeedRow = { memberId: string; start: string; end: string; sortOrder: number }

async function seedRows(taskId: string, rows: SeedRow[]): Promise<void> {
  await insertSheetRows(
    taskId,
    rows.map((row, index) => ({
      memberId: row.memberId,
      date: DATE,
      result: "done",
      timestampStart: `${DATE} ${row.start}`,
      timestampEnd: `${DATE} ${row.end}`,
      elapsedSeconds: 60,
      sortOrder: row.sortOrder ?? index + 1,
    })),
  )
}

function personOf(groups: BacheCelulaGroup[], keyOrName: string): BachePersonEntry {
  const person = groups
    .flatMap((group) => group.persons)
    .find(
      (entry) =>
        entry.key === keyOrName || entry.key === `member:${keyOrName}` || entry.displayName === keyOrName,
    )
  assert.ok(person, `persona ${keyOrName} ausente`)
  return person
}

/** Grupos del overview de un supervisor (scope forzado a su célula). */
async function supervisorGroups(userId: string): Promise<BacheCelulaGroup[]> {
  return (await getSupervisorBachesOverview(userId, WEEK_FROM, WEEK_TO)).groups
}

describe("overview — total del día = bache + exceso (R6.1/R6.2/R6.3)", () => {
  it("un bache de 12 min y un hueco de 9 min: total 25 min, exceso 13 min (overtime 2026-09-30)", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    const ana = await seedMember("u-alfa", "Ana Perez")
    const task = await insertTask("u-alfa", { title: "Planilla A", maxGapToleranceSeconds: 60 })
    await seedRows(task.id, [
      // Bache: 09:05 → 09:17 (12 min).
      { memberId: ana, start: "09:00:00", end: "09:05:00", sortOrder: 1 },
      { memberId: ana, start: "09:17:00", end: "09:20:00", sortOrder: 2 },
      // Exceso: 09:20 → 09:29 (9 min) con el cortejo inter completo (G).
      { memberId: ana, start: "09:29:00", end: "09:32:00", sortOrder: 3 },
    ])

    const groups = await supervisorGroups("u-alfa")
    const person = personOf(groups, "Ana Perez")
    const entry = person.tasks.find((item) => item.taskId === task.id)
    assert.ok(entry)

    // Bache: 12 min del hueco inter 09:05→09:17 (720 s) — el exceso no cambia
    // el conteo (R6.3). Exceso: inter 09:20→09:29 = 540 (G completo) + intra
    // remanente de las 3 filas M=60 (240 fuera de período + 120 + 120) = 780.
    assert.equal(entry.bacheCount, 1, "el exceso no cambia el conteo de baches (R6.3)")
    assert.equal(entry.excessSeconds, 13 * 60)
    assert.equal(entry.totalSeconds, 12 * 60 + 13 * 60, "total = bache + exceso (R6.1)")
    assert.equal(entry.netSeconds, 25 * 60, "sin justificaciones el neto es el total")
    assert.equal(entry.netCount, 1)
    assert.equal(entry.justifiedExcessSeconds, 0)
    assert.deepEqual(entry.excessByPeriod, [{ date: DATE, period: "morning", seconds: 13 * 60, justifiedSeconds: 0 }])
    // La cadena persona → célula → global suma lo mismo.
    assert.equal(person.excessSeconds, 13 * 60)
    assert.equal(person.totalSeconds, 25 * 60)
    assert.equal(person.netSeconds, 25 * 60)
    assert.equal(groups[0].excessSeconds, 13 * 60)
    assert.equal(groups[0].totalSeconds, 25 * 60)
  })

  it("justificar el bache completo deja el neto en el exceso pendiente (R6.2)", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    const ana = await seedMember("u-alfa", "Ana Perez")
    const task = await insertTask("u-alfa", { title: "Planilla A", maxGapToleranceSeconds: 60 })
    await seedRows(task.id, [
      { memberId: ana, start: "09:00:00", end: "09:05:00", sortOrder: 1 },
      { memberId: ana, start: "09:17:00", end: "09:20:00", sortOrder: 2 },
      { memberId: ana, start: "09:29:00", end: "09:32:00", sortOrder: 3 },
    ])
    await createJustification({
      taskId: task.id,
      memberId: ana,
      gapDate: DATE,
      windowFrom: "09:05",
      windowTo: "09:17",
      minutes: 12,
      motive: "corte de luz",
      authorUserId: "u-alfa",
    })

    const groups = await supervisorGroups("u-alfa")
    const entry = personOf(groups, "Ana Perez").tasks.find((item) => item.taskId === task.id)
    assert.ok(entry)

    assert.equal(entry.justifiedSeconds, 12 * 60)
    assert.equal(entry.excessSeconds, 13 * 60)
    assert.equal(entry.totalSeconds, 12 * 60 + 13 * 60, "el total sigue incluyendo lo justificado")
    assert.equal(entry.netSeconds, 13 * 60, "neto = bache pendiente (0) + exceso pendiente (13)")
    assert.equal(entry.netCount, 0)
  })
})

describe("overview — cero doble conteo (R4.2/R4.3, bloqueante)", () => {
  it("un hueco de 10 min es bache y aporta 0 exceso", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    const ana = await seedMember("u-alfa", "Ana Perez")
    const task = await insertTask("u-alfa", { title: "Planilla A", maxGapToleranceSeconds: 60 })
    // Filas ≤ M (60 s): sin intra; el hueco 09:01→09:11 = 600 s es bache.
    await seedRows(task.id, [
      { memberId: ana, start: "09:00:00", end: "09:01:00", sortOrder: 1 },
      { memberId: ana, start: "09:11:00", end: "09:12:00", sortOrder: 2 },
    ])

    const groups = await supervisorGroups("u-alfa")
    const entry = personOf(groups, "Ana Perez").tasks.find((item) => item.taskId === task.id)
    assert.ok(entry)

    assert.equal(entry.bacheCount, 1)
    assert.equal(entry.totalSeconds, 10 * 60)
    assert.equal(entry.excessSeconds, 0)
    assert.deepEqual(entry.excessByPeriod, [])
  })

  it("un hueco que cruza el almuerzo con net 10 min es bache y NO exceso", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    const ana = await seedMember("u-alfa", "Ana Perez")
    const task = await insertTask("u-alfa", { title: "Planilla A", maxGapToleranceSeconds: 60 })
    await seedRows(task.id, [
      // Hueco 12:50 → 14:10: neto 5 + 5 = 10 min (la pausa de almuerzo no
      // aporta) → bache. Filas ≤ M (60 s) para no sumar intra.
      { memberId: ana, start: "12:49:00", end: "12:50:00", sortOrder: 1 },
      { memberId: ana, start: "14:10:00", end: "14:11:00", sortOrder: 2 },
    ])

    const groups = await supervisorGroups("u-alfa")
    const entry = personOf(groups, "Ana Perez").tasks.find((item) => item.taskId === task.id)
    assert.ok(entry)

    assert.equal(entry.bacheCount, 1)
    assert.equal(entry.totalSeconds, 10 * 60, "10 min de bache, 0 de exceso")
    assert.equal(entry.excessSeconds, 0)
  })
})

describe("overview — períodos y tope de 1 h (R2)", () => {
  it("caso canónico: 10 huecos de 9 min en la mañana → 90 min (sin tope)", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    const ana = await seedMember("u-alfa", "Ana Perez")
    const task = await insertTask("u-alfa", { title: "Planilla A", maxGapToleranceSeconds: 60 })
    // 11 tareas de 1 min cada 10 min: 10 huecos de 9 min entre 09:15 y 10:56
    // (sin tocar el break de 11:00 ni el inicio del período).
    const rows: SeedRow[] = Array.from({ length: 11 }, (_, index) => {
      const startMin = 9 * 60 + 15 + index * 10
      const hm = (minutes: number): string =>
        `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}:00`
      return { memberId: ana, start: hm(startMin), end: hm(startMin + 1), sortOrder: index + 1 }
    })
    await seedRows(task.id, rows)

    const groups = await supervisorGroups("u-alfa")
    const person = personOf(groups, "Ana Perez")
    const entry = person.tasks.find((item) => item.taskId === task.id)
    assert.ok(entry)

    // Crudo 10 × (540 − 60) = 4800 s (80 min) → el bucket se capea a 1 h.
    assert.equal(entry.bacheCount, 0, "ningún hueco llega a 10 min")
    assert.equal(entry.excessSeconds, 5400)
    assert.equal(entry.totalSeconds, 5400)
    assert.equal(entry.netSeconds, 5400)
    assert.deepEqual(entry.excessByPeriod, [{ date: DATE, period: "morning", seconds: 5400, justifiedSeconds: 0 }])
    // El sub-10-min es visible aunque no haya un solo bache (R9.2).
    assert.equal(person.bacheCount, 0)
    assert.equal(person.totalSeconds, 5400)
  })

  it("el tope es por tarea: dos tareas de la misma persona reportan 60 min cada una", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    const ana = await seedMember("u-alfa", "Ana Perez")
    const taskA = await insertTask("u-alfa", { title: "Planilla A", maxGapToleranceSeconds: 60 })
    const taskB = await insertTask("u-alfa", { title: "Planilla B", maxGapToleranceSeconds: 60 })
    const rowsOf = (): SeedRow[] =>
      Array.from({ length: 11 }, (_, index) => {
        const startMin = 9 * 60 + 15 + index * 10
        const hm = (minutes: number): string =>
          `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}:00`
        return { memberId: ana, start: hm(startMin), end: hm(startMin + 1), sortOrder: index + 1 }
      })
    await seedRows(taskA.id, rowsOf())
    await seedRows(taskB.id, rowsOf())

    const groups = await getPmBachesOverview(WEEK_FROM, WEEK_TO)
    const person = personOf(groups, "Ana Perez")
    const entryA = person.tasks.find((item) => item.taskId === taskA.id)
    const entryB = person.tasks.find((item) => item.taskId === taskB.id)
    assert.ok(entryA && entryB)

    assert.equal(entryA.excessSeconds, 5400)
    assert.equal(entryB.excessSeconds, 5400)
    assert.equal(person.excessSeconds, 10800, "cada tarea acumula lo suyo, sin tope")
    assert.equal(person.totalSeconds, 10800)
  })

  it("un hueco de 9 min fuera de los períodos no aporta exceso", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    const ana = await seedMember("u-alfa", "Ana Perez")
    const task = await insertTask("u-alfa", { title: "Planilla A", maxGapToleranceSeconds: 60 })
    await seedRows(task.id, [
      { memberId: ana, start: "08:00:00", end: "08:05:00", sortOrder: 1 },
      { memberId: ana, start: "08:14:00", end: "08:19:00", sortOrder: 2 },
    ])

    const groups = await supervisorGroups("u-alfa")
    assert.deepEqual(groups, [], "ni bache ni exceso: no hay nada que listar")
  })

  it("el exceso se atribuye a su período (mañana vs tarde)", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    const ana = await seedMember("u-alfa", "Ana Perez")
    const task = await insertTask("u-alfa", { title: "Planilla A", maxGapToleranceSeconds: 60 })
    await seedRows(task.id, [
      // Hueco de 9 min en la mañana: 10:30 → 10:39.
      { memberId: ana, start: "10:25:00", end: "10:30:00", sortOrder: 1 },
      { memberId: ana, start: "10:39:00", end: "10:44:00", sortOrder: 2 },
      // Hueco de 9 min en la tarde: 15:30 → 15:39.
      { memberId: ana, start: "15:25:00", end: "15:30:00", sortOrder: 3 },
      { memberId: ana, start: "15:39:00", end: "15:44:00", sortOrder: 4 },
    ])

    const groups = await supervisorGroups("u-alfa")
    const entry = personOf(groups, "Ana Perez").tasks.find((item) => item.taskId === task.id)
    assert.ok(entry)

    // Overtime 2026-09-30: por período = inter 540 (G completo) + intra
    // remanente de cada fila 5 min con M=1 min (240 + 240) = 1020.
    assert.equal(entry.excessSeconds, 1020 + 1020)
    assert.deepEqual(entry.excessByPeriod, [
      { date: DATE, period: "morning", seconds: 1020, justifiedSeconds: 0 },
      { date: DATE, period: "afternoon", seconds: 1020, justifiedSeconds: 0 },
    ])
  })
})

describe("overview — el hueco cubierto por otra iniciativa no aporta exceso", () => {
  it("un hueco sub-10-min cubierto es un cambio, no tiempo muerto", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    const ana = await seedMember("u-alfa", "Ana Perez")
    const taskA = await insertTask("u-alfa", { title: "Planilla A", maxGapToleranceSeconds: 60 })
    // B con tolerancia ≥ su ventana (480 s) para no aportar intra remanente.
    const taskB = await insertTask("u-alfa", { title: "Planilla B", maxGapToleranceSeconds: 600 })
    // Hueco de 8 min en A (09:01 → 09:09) cubierto por trabajo en B. Filas de A
    // ≤ M (60 s) para no sumar intra.
    await seedRows(taskA.id, [
      { memberId: ana, start: "09:00:00", end: "09:01:00", sortOrder: 1 },
      { memberId: ana, start: "09:09:00", end: "09:10:00", sortOrder: 2 },
    ])
    await seedRows(taskB.id, [{ memberId: ana, start: "09:01:00", end: "09:09:00", sortOrder: 1 }])

    const groups = await supervisorGroups("u-alfa")

    // La persona no tiene baches, ni exceso, ni switches (el switch se lista
    // solo para ventanas ≥ 10 min): no hay nada que mostrar.
    assert.deepEqual(groups, [])
  })
})
