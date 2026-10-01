/**
 * Baches / Inactividad overview — agregación semanal persona → tarea,
 * orden DESC, scope por célula (supervisor = propia, PM = todas agrupadas)
 * y descarte de cobertura cross-task.
 *
 * Sigue los patrones de tests/pm-dashboard-baches.test.ts (recompute en
 * vivo desde task_sheet_rows) y tests/task-sheets-detectors.test.ts (seed
 * users/members/tasks/rows contra la BD temporal).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import {
  BACHES_CUSTOM_MAX_DAYS,
  getPmBachesOverview,
  getSupervisorBachesOverview,
  mondayOfISO,
  monthRangeOfISO,
  resolveBachesCelula,
  resolveBachesRange,
  selectPmBachesGroups,
  weekRangeOfISO,
  type BacheCelulaGroup,
  type BachePersonEntry,
} from "@/lib/services/baches-overview"
import { upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows } from "@/lib/db/repos/task-sheets"
import { groupBachesByDay } from "@/components/feature/seguimiento/format"
import { addDays, todayISO } from "@/lib/domain/date"
import { resetDb, testDb } from "./helpers/db"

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

/**
 * People row for Supabase matching. The canonical id must equal the member's
 * normalized name so `reclusterCelula` (fired by insertMember) links the
 * member to this person instead of creating a fresh people row.
 */
async function seedPerson(id: string, displayName: string, email: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
    args: [id, id, displayName, new Date().toISOString(), email],
  })
}

type SeedRow = { memberId: string; date: string; start: string; end: string; sortOrder: number }

async function seedRows(taskId: string, rows: SeedRow[]): Promise<void> {
  await insertSheetRows(
    taskId,
    rows.map((row) => ({
      memberId: row.memberId,
      date: row.date,
      result: "done",
      timestampStart: `${row.date} ${row.start}`,
      timestampEnd: `${row.date} ${row.end}`,
      elapsedSeconds: 60,
      sortOrder: row.sortOrder,
    })),
  )
}

// Semana de referencia: lunes 2026-08-24 → domingo 2026-08-30.
const MONDAY = "2026-08-24"
const SUNDAY = "2026-08-30"
const TUESDAY = "2026-08-25"

describe("resolveBachesRange — Semana / Mes", () => {
  it("lunes de una semana (miércoles → lunes anterior)", () => {
    assert.equal(mondayOfISO("2026-08-26"), MONDAY)
    assert.equal(mondayOfISO(MONDAY), MONDAY)
    assert.equal(mondayOfISO(SUNDAY), MONDAY)
  })

  it("semana = lunes → domingo del ancla", () => {
    assert.deepEqual(weekRangeOfISO("2026-08-26"), { desde: MONDAY, hasta: SUNDAY })
  })

  it("mes = mes calendario completo del ancla", () => {
    assert.deepEqual(monthRangeOfISO("2026-08-26"), { desde: "2026-08-01", hasta: "2026-08-31" })
    assert.deepEqual(monthRangeOfISO("2026-09-11"), { desde: "2026-09-01", hasta: "2026-09-30" })
  })

  it("default = semana actual; periodo/ref inválidos caen a semana+hoy", () => {
    const fallback = resolveBachesRange({ periodo: "quincena", ref: "no-fecha" })
    assert.equal(fallback.periodo, "semana")
    assert.equal(fallback.ref, todayISO())
    assert.deepEqual({ desde: fallback.desde, hasta: fallback.hasta }, weekRangeOfISO(todayISO()))
  })
})

describe("getSupervisorBachesOverview — scope forzado a la célula propia", () => {
  it("agrega por semana persona → tarea con cada bache (fecha + inicio-fin)", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    const ana = await seedMember("u-alfa", "Ana Perez")
    const task = await insertTask("u-alfa", { title: "Planilla A" })
    await seedRows(task.id, [
      { memberId: ana, date: TUESDAY, start: "09:00:00", end: "09:05:00", sortOrder: 1 },
      { memberId: ana, date: TUESDAY, start: "09:30:00", end: "09:32:00", sortOrder: 2 },
    ])

    const result = await getSupervisorBachesOverview("u-alfa", MONDAY, SUNDAY)

    assert.equal(result.celula, "Alfa")
    assert.equal(result.groups.length, 1)
    const [person] = result.groups[0].persons
    assert.equal(person.displayName, "Ana Perez")
    assert.equal(person.totalSeconds, 25 * 60)
    assert.equal(person.tasks.length, 1)
    assert.equal(person.tasks[0].taskTitle, "Planilla A")
    assert.equal(person.tasks[0].totalSeconds, 25 * 60)
    assert.deepEqual(person.tasks[0].baches, [
      {
        date: TUESDAY,
        from: `${TUESDAY} 09:05:00`,
        to: `${TUESDAY} 09:30:00`,
        seconds: 25 * 60,
        justified: false,
        justificationMotive: null,
      },
    ])
  })

  it("ordena miembros DESC por total de bache", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    const ana = await seedMember("u-alfa", "Ana Perez")
    const bruno = await seedMember("u-alfa", "Bruno Diaz")
    const task = await insertTask("u-alfa", { title: "Planilla A" })
    await seedRows(task.id, [
      { memberId: ana, date: TUESDAY, start: "09:00:00", end: "09:05:00", sortOrder: 1 },
      { memberId: ana, date: TUESDAY, start: "09:30:00", end: "09:32:00", sortOrder: 2 },
      { memberId: bruno, date: TUESDAY, start: "09:00:00", end: "09:05:00", sortOrder: 3 },
      { memberId: bruno, date: TUESDAY, start: "10:05:00", end: "10:07:00", sortOrder: 4 },
    ])

    const result = await getSupervisorBachesOverview("u-alfa", MONDAY, SUNDAY)

    const names = result.groups[0].persons.map((person) => person.displayName)
    assert.deepEqual(names, ["Bruno Diaz", "Ana Perez"])
    assert.equal(result.groups[0].persons[0].totalSeconds, 60 * 60)
  })

  it("solo ve su célula (los baches de otra célula no aparecen)", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    await seedUser("u-beta", "beta", "Beta")
    const ana = await seedMember("u-alfa", "Ana Perez")
    const carla = await seedMember("u-beta", "Carla Ruiz")
    const task = await insertTask("u-alfa", { title: "Planilla A" })
    await seedRows(task.id, [
      { memberId: ana, date: TUESDAY, start: "09:00:00", end: "09:05:00", sortOrder: 1 },
      { memberId: ana, date: TUESDAY, start: "09:30:00", end: "09:32:00", sortOrder: 2 },
      { memberId: carla, date: TUESDAY, start: "09:00:00", end: "09:05:00", sortOrder: 3 },
      { memberId: carla, date: TUESDAY, start: "10:05:00", end: "10:10:00", sortOrder: 4 },
    ])

    const result = await getSupervisorBachesOverview("u-alfa", MONDAY, SUNDAY)

    assert.equal(result.groups.length, 1)
    assert.deepEqual(
      result.groups[0].persons.map((person) => person.displayName),
      ["Ana Perez"],
    )
  })

  it("sin célula → vacío con flag (la página pinta el empty, no crashea)", async () => {
    await seedUser("u-nocel", "nocel", null)

    const result = await getSupervisorBachesOverview("u-nocel", MONDAY, SUNDAY)

    assert.equal(result.celula, null)
    assert.deepEqual(result.groups, [])
  })

  it("cobertura cross-task: trabajar en otra iniciativa durante el hueco no es bache", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    const ana = await seedMember("u-alfa", "Ana Perez")
    const taskA = await insertTask("u-alfa", { title: "Planilla A" })
    // B con tolerancia ≥ su ventana (600 s): su fila de cobertura no aporta
    // remanente intra (el test mira solo la cobertura cross-task).
    const taskB = await insertTask("u-alfa", { title: "Planilla B", maxGapToleranceSeconds: 600 })
    await seedRows(taskA.id, [
      { memberId: ana, date: TUESDAY, start: "09:00:00", end: "09:05:00", sortOrder: 1 },
      { memberId: ana, date: TUESDAY, start: "09:30:00", end: "09:32:00", sortOrder: 2 },
    ])

    // Sin cobertura: el hueco 09:05 → 09:30 sí es bache.
    const before = await getSupervisorBachesOverview("u-alfa", MONDAY, SUNDAY)
    assert.equal(before.groups[0].persons[0].totalSeconds, 25 * 60)

    // Una fila de B pisa el hueco (cobertura, no intra).
    await seedRows(taskB.id, [
      { memberId: ana, date: TUESDAY, start: "09:10:00", end: "09:20:00", sortOrder: 1 },
    ])

    const after = await getSupervisorBachesOverview("u-alfa", MONDAY, SUNDAY)
    // Sin baches pendientes (métricas en cero, igual que antes) pero el porqué
    // visible: el hueco de Planilla A es un cambio de iniciativa cubierto por
    // Planilla B.
    assert.equal(after.groups[0]?.bacheCount, 0)
    assert.equal(after.groups[0]?.totalSeconds, 0)
    assert.equal(after.groups[0]?.netSeconds, 0)
    assert.equal(after.groups[0]?.netCount, 0)
    const [ana2] = after.groups[0]?.persons ?? []
    assert.ok(ana2)
    assert.equal(ana2.switchCount, 1)
    assert.equal(ana2.switchSeconds, 25 * 60)
    const taskAEntry = ana2.tasks.find((entry) => entry.taskId === taskA.id)
    assert.ok(taskAEntry)
    assert.equal(taskAEntry.baches.length, 0)
    assert.deepEqual(taskAEntry.switches.map((item) => item.coveredBy), [["Planilla B"]])
  })

  it("el umbral legacy ya no eleva el piso de lectura (R1.3)", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    const ana = await seedMember("u-alfa", "Ana Perez")
    // `gap_threshold_seconds` deprecado con un valor que ANTES elevaba el piso
    // (max(3600, 600) = 1 h): el hueco de 25 min quedaba fuera del conteo.
    const task = await insertTask("u-alfa", { title: "Planilla Legacy", gapThresholdSeconds: 3600 })
    await seedRows(task.id, [
      { memberId: ana, date: TUESDAY, start: "09:00:00", end: "09:05:00", sortOrder: 1 },
      { memberId: ana, date: TUESDAY, start: "09:30:00", end: "09:32:00", sortOrder: 2 },
    ])

    const result = await getSupervisorBachesOverview("u-alfa", MONDAY, SUNDAY)

    assert.equal(result.groups[0].persons[0].totalSeconds, 25 * 60)
    assert.equal(result.groups[0].persons[0].bacheCount, 1)
  })
})

describe("getPmBachesOverview — todas las células agrupadas", () => {
  it("agrupa por célula, miembros DESC dentro de cada una, Sin célula al final", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    await seedUser("u-beta", "beta", "Beta")
    await seedUser("u-solo", "solo", null)
    const ana = await seedMember("u-alfa", "Ana Perez")
    const bruno = await seedMember("u-alfa", "Bruno Diaz")
    const carla = await seedMember("u-beta", "Carla Ruiz")
    const solo = await seedMember("u-solo", "Solo Suelt")
    const task = await insertTask("u-alfa", { title: "Planilla A" })
    await seedRows(task.id, [
      // Alfa: Bruno 60 min > Ana 25 min.
      { memberId: bruno, date: TUESDAY, start: "09:00:00", end: "09:05:00", sortOrder: 1 },
      { memberId: bruno, date: TUESDAY, start: "10:05:00", end: "10:07:00", sortOrder: 2 },
      { memberId: ana, date: TUESDAY, start: "09:00:00", end: "09:05:00", sortOrder: 3 },
      { memberId: ana, date: TUESDAY, start: "09:30:00", end: "09:32:00", sortOrder: 4 },
      // Beta: 60 min (igual que Bruno, otra célula).
      { memberId: carla, date: TUESDAY, start: "09:00:00", end: "09:05:00", sortOrder: 5 },
      { memberId: carla, date: TUESDAY, start: "10:05:00", end: "10:07:00", sortOrder: 6 },
      // Sin célula: 15 min (fuera del break de la mañana y del almuerzo).
      { memberId: solo, date: TUESDAY, start: "12:00:00", end: "12:05:00", sortOrder: 7 },
      { memberId: solo, date: TUESDAY, start: "12:20:00", end: "12:25:00", sortOrder: 8 },
    ])

    const groups = await getPmBachesOverview(MONDAY, SUNDAY)

    assert.equal(groups.length, 3)
    // Peor célula primero (Alfa 85 min > Beta 60 min), Sin célula al final.
    assert.equal(groups[0].celula, "Alfa")
    assert.equal(groups[1].celula, "Beta")
    assert.equal(groups[2].celula, null)
    assert.deepEqual(
      groups[0].persons.map((person) => person.displayName),
      ["Bruno Diaz", "Ana Perez"],
    )
    assert.equal(groups[0].totalSeconds, 85 * 60)
    assert.deepEqual(
      groups[1].persons.map((person) => person.displayName),
      ["Carla Ruiz"],
    )
  })
})

describe("getSupervisorBachesOverview — merge de baches Supabase (plataforma)", () => {
  it("mergea planilla + plataforma de la misma persona en UNA entrada", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    await seedPerson("juan.munoz", "Juan Muñoz", "juan.munoz@grupokelsoft.com")
    const juan = await seedMember("u-alfa", "Juan Muñoz")
    const task = await insertTask("u-alfa", { title: "Planilla A" })
    await seedRows(task.id, [
      // Bache de planilla: 09:05 → 09:30 (25 min).
      { memberId: juan, date: TUESDAY, start: "09:00:00", end: "09:05:00", sortOrder: 1 },
      { memberId: juan, date: TUESDAY, start: "09:30:00", end: "09:32:00", sortOrder: 2 },
    ])
    // Plataforma: misma persona (match por email) con un hueco de 15 min.
    await upsertInitiative({ schemaId: "s1", name: "Init 1" })
    await upsertDelivery({
      eventId: 1,
      schemaId: "s1",
      taskId: "t1",
      rpcUsername: "juan.munoz",
      rpcFullName: "Juan Muñoz",
      submittedAt: "2026-08-25T12:05:00.000Z", // 09:05 ART, fin de la ventana
      durationSeconds: 300,
    })
    await upsertDelivery({
      eventId: 2,
      schemaId: "s1",
      taskId: "t2",
      rpcUsername: "juan.munoz",
      rpcFullName: "Juan Muñoz",
      submittedAt: "2026-08-25T12:30:00.000Z", // 09:30 ART → inicio 09:20 ART
      durationSeconds: 600,
    })

    const result = await getSupervisorBachesOverview("u-alfa", MONDAY, SUNDAY)

    assert.equal(result.groups.length, 1)
    assert.equal(result.groups[0].celula, "Alfa")
    const [person] = result.groups[0].persons
    assert.equal(person.displayName, "Juan Muñoz")
    // Cobertura cross-source (capa 1): el hueco de planilla 09:05→09:30 pisa
    // trabajo real en plataforma (t2 09:20–09:30) → era un phantom y se
    // descarta entero (sin prorrateo, igual que cross-task), visible como
    // cambio de iniciativa. Quedan SOLO los 25 min de plataforma (gap 15 + self
    // 10: t2 de 10 min net es bache ella misma). Sin el filtro serían 50 con
    // 09:20–09:30 contado dos veces (trabajo en B + bache en A).
    assert.equal(person.totalSeconds, 25 * 60)
    assert.equal(person.bacheCount, 2)
    assert.equal(person.switchCount, 1)
    assert.equal(person.switchSeconds, 25 * 60)

    // La tarea de planilla queda SOLO con el switch (0 baches, 0 minutos).
    const sheets = person.tasks.find((entry) => entry.taskId === task.id)
    assert.ok(sheets)
    assert.equal(sheets.bacheCount, 0)
    assert.equal(sheets.totalSeconds, 0)
    assert.equal(sheets.netSeconds, 0)
    assert.equal(sheets.netCount, 0)
    assert.deepEqual(sheets.switches, [
      {
        date: TUESDAY,
        from: `${TUESDAY} 09:05:00`,
        to: `${TUESDAY} 09:30:00`,
        seconds: 25 * 60,
        coveredBy: ["Init 1"],
      },
    ])

    const supa = person.tasks.find((entry) => entry.taskId === "supabase:s1")
    assert.ok(supa)
    assert.equal(supa.taskTitle, "Init 1")
    assert.equal(supa.totalSeconds, 25 * 60)
    assert.deepEqual(supa.switches, [])
    assert.deepEqual(supa.baches, [
      { date: TUESDAY, from: "09:05", to: "09:20", seconds: 15 * 60, justified: false, justificationMotive: null, kind: "gap" },
      { date: TUESDAY, from: "09:20", to: "09:30", seconds: 10 * 60, justified: false, justificationMotive: null, kind: "self" },
    ])
  })

  it("incluye personas con SOLO baches de plataforma (sin filas de planilla)", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    await seedPerson("lucia.fernandez", "Lucía Fernández", "lucia.fernandez@grupokelsoft.com")
    await seedMember("u-alfa", "Lucía Fernández")
    await upsertInitiative({ schemaId: "s2", name: "Init 2" })
    await upsertDelivery({
      eventId: 11,
      schemaId: "s2",
      taskId: "t1",
      rpcUsername: "lucia.fernandez",
      submittedAt: "2026-08-25T12:05:00.000Z",
      durationSeconds: 300,
    })
    await upsertDelivery({
      eventId: 12,
      schemaId: "s2",
      taskId: "t2",
      rpcUsername: "lucia.fernandez",
      submittedAt: "2026-08-25T12:30:00.000Z",
      durationSeconds: 600,
    })

    const result = await getSupervisorBachesOverview("u-alfa", MONDAY, SUNDAY)

    assert.equal(result.groups.length, 1)
    const [person] = result.groups[0].persons
    assert.equal(person.displayName, "Lucía Fernández")
    assert.equal(person.tasks.length, 1)
    assert.equal(person.tasks[0].taskId, "supabase:s2")
    // Gap 15 + self 10 (tarea-y-espera: t2 de 10 min net es bache).
    assert.equal(person.tasks[0].totalSeconds, 25 * 60)
  })

  it("NO ve baches de plataforma de personas fuera de su célula", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    await seedUser("u-beta", "beta", "Beta")
    await seedPerson("pedro.sosa", "Pedro Sosa", "pedro.sosa@grupokelsoft.com")
    await seedMember("u-beta", "Pedro Sosa")
    await upsertInitiative({ schemaId: "s3", name: "Init 3" })
    await upsertDelivery({
      eventId: 21,
      schemaId: "s3",
      taskId: "t1",
      rpcUsername: "pedro.sosa",
      submittedAt: "2026-08-25T12:05:00.000Z",
      durationSeconds: 300,
    })
    await upsertDelivery({
      eventId: 22,
      schemaId: "s3",
      taskId: "t2",
      rpcUsername: "pedro.sosa",
      submittedAt: "2026-08-25T12:30:00.000Z",
      durationSeconds: 600,
    })

    // Alfa no ve a Pedro (Beta): scope forzado, sin baches.
    const alfa = await getSupervisorBachesOverview("u-alfa", MONDAY, SUNDAY)
    assert.deepEqual(alfa.groups, [])
    // Beta sí lo ve (sanity del seed).
    const beta = await getSupervisorBachesOverview("u-beta", MONDAY, SUNDAY)
    assert.equal(beta.groups.length, 1)
    assert.equal(beta.groups[0].persons[0].displayName, "Pedro Sosa")
  })
})

describe("selectPmBachesGroups — ranking plano en Todas las células", () => {
  function person(key: string, displayName: string, totalSeconds: number, bacheCount: number): BachePersonEntry {
    return {
      key,
      displayName,
      totalSeconds,
      bacheCount,
      justifiedSeconds: 0,
      justifiedCount: 0,
      partialCount: 0,
      excessSeconds: 0,
      justifiedExcessSeconds: 0,
      netSeconds: totalSeconds,
      netCount: bacheCount,
      switchCount: 0,
      switchSeconds: 0,
      tasks: [],
    }
  }

  function group(
    celula: string | null,
    totalSeconds: number,
    bacheCount: number,
    persons: BachePersonEntry[],
  ): BacheCelulaGroup {
    return {
      celula,
      totalSeconds,
      bacheCount,
      justifiedSeconds: 0,
      justifiedCount: 0,
      partialCount: 0,
      excessSeconds: 0,
      justifiedExcessSeconds: 0,
      netSeconds: totalSeconds,
      netCount: bacheCount,
      switchCount: 0,
      switchSeconds: 0,
      persons,
    }
  }

  const grouped: BacheCelulaGroup[] = [
    group("Alfa", 100, 1, [person("a", "Ana", 100, 1)]),
    group("Beta", 200, 2, [person("b", "Beto", 150, 1), person("c", "Caro", 50, 1)]),
  ]

  it("celula null → aplanado global DESC (totalSeconds, luego bacheCount)", () => {
    const flat = selectPmBachesGroups(grouped, null)
    assert.equal(flat.length, 1)
    assert.equal(flat[0].celula, null)
    assert.deepEqual(
      flat[0].persons.map((entry) => entry.displayName),
      ["Beto", "Ana", "Caro"],
    )
    assert.equal(flat[0].totalSeconds, 300)
    assert.equal(flat[0].bacheCount, 3)
  })

  it("empate en totalSeconds se desempata por bacheCount DESC", () => {
    const empate: BacheCelulaGroup[] = [
      group("Alfa", 200, 2, [person("a", "Ana", 100, 1)]),
      group("Beta", 300, 3, [person("b", "Beto", 100, 2)]),
    ]
    const flat = selectPmBachesGroups(empate, null)
    assert.deepEqual(
      flat[0].persons.map((entry) => entry.displayName),
      ["Beto", "Ana"],
    )
  })

  it("sin personas → [] (la vista pinta el empty)", () => {
    assert.deepEqual(selectPmBachesGroups([], null), [])
  })

  it("con célula seleccionada filtra sin aplanar (agrupado intacto)", () => {
    const filtered = selectPmBachesGroups(grouped, "Beta")
    assert.equal(filtered.length, 1)
    assert.equal(filtered[0].celula, "Beta")
    assert.deepEqual(
      filtered[0].persons.map((entry) => entry.displayName),
      ["Beto", "Caro"],
    )
  })
})

describe("resolveBachesRange — Personalizado (desde/hasta explícito)", () => {
  it("rango explícito se devuelve tal cual (ref = hasta, sin error)", () => {
    const range = resolveBachesRange({ periodo: "personalizado", desde: "2026-08-24", hasta: "2026-08-26" })
    assert.equal(range.periodo, "personalizado")
    assert.equal(range.desde, "2026-08-24")
    assert.equal(range.hasta, "2026-08-26")
    assert.equal(range.ref, "2026-08-26")
    assert.equal(range.rangeError, null)
  })

  it("presets semana/mes ignoran desde/hasta (agregación sin cambios)", () => {
    const semana = resolveBachesRange({
      periodo: "semana",
      ref: "2026-08-26",
      desde: "2026-01-01",
      hasta: "2026-12-31",
    })
    assert.deepEqual({ desde: semana.desde, hasta: semana.hasta }, { desde: MONDAY, hasta: SUNDAY })
    assert.equal(semana.rangeError, null)
    const mes = resolveBachesRange({
      periodo: "mes",
      ref: "2026-08-26",
      desde: "2026-01-01",
      hasta: "2026-12-31",
    })
    assert.deepEqual({ desde: mes.desde, hasta: mes.hasta }, { desde: "2026-08-01", hasta: "2026-08-31" })
    assert.equal(mes.rangeError, null)
  })

  it("presets devuelven rangeError null (vista no pinta error)", () => {
    assert.equal(resolveBachesRange({}).rangeError, null)
  })

  it("desde > hasta → error inline con eco de los valores", () => {
    const range = resolveBachesRange({ periodo: "personalizado", desde: "2026-08-26", hasta: "2026-08-24" })
    assert.equal(range.desde, "2026-08-26")
    assert.equal(range.hasta, "2026-08-24")
    assert.match(range.rangeError ?? "", /anterior o igual/)
  })

  it("una sola fecha válida → día único (como resolveDateRange)", () => {
    const soloDesde = resolveBachesRange({ periodo: "personalizado", desde: "2026-08-25" })
    assert.equal(soloDesde.desde, "2026-08-25")
    assert.equal(soloDesde.hasta, "2026-08-25")
    assert.equal(soloDesde.rangeError, null)
    const soloHasta = resolveBachesRange({ periodo: "personalizado", hasta: "2026-08-25" })
    assert.equal(soloHasta.desde, "2026-08-25")
    assert.equal(soloHasta.hasta, "2026-08-25")
    assert.equal(soloHasta.rangeError, null)
  })

  it("fecha con formato inválido se ignora (vale la otra)", () => {
    const range = resolveBachesRange({ periodo: "personalizado", desde: "no-fecha", hasta: "2026-08-25" })
    assert.equal(range.desde, "2026-08-25")
    assert.equal(range.hasta, "2026-08-25")
    assert.equal(range.rangeError, null)
  })

  it("sin fechas → semana actual + error que lo explica", () => {
    const range = resolveBachesRange({ periodo: "personalizado" })
    assert.deepEqual({ desde: range.desde, hasta: range.hasta }, weekRangeOfISO(todayISO()))
    assert.match(range.rangeError ?? "", /desde y un hasta/)
  })

  it("hasta futuro → clamp a hoy", () => {
    const desde = addDays(todayISO(), -10)
    const range = resolveBachesRange({ periodo: "personalizado", desde, hasta: addDays(todayISO(), 5) })
    assert.equal(range.desde, desde)
    assert.equal(range.hasta, todayISO())
    assert.equal(range.rangeError, null)
  })

  it(`rango más largo que ${BACHES_CUSTOM_MAX_DAYS} días → clamp al tope`, () => {
    const range = resolveBachesRange({ periodo: "personalizado", desde: "2020-01-01", hasta: "2020-12-31" })
    assert.equal(range.desde, "2020-01-01")
    assert.equal(range.hasta, addDays("2020-01-01", BACHES_CUSTOM_MAX_DAYS - 1))
    assert.equal(range.rangeError, null)
  })
})

describe("resolveBachesCelula — filtro ?celula= de la vista PM", () => {
  const known = ["Alfa", "Beta"]

  it("célula conocida → se devuelve tal cual", () => {
    assert.equal(resolveBachesCelula("Alfa", known), "Alfa")
  })

  it("desconocida, vacía o ausente → null (Todas las células)", () => {
    assert.equal(resolveBachesCelula("Gamma", known), null)
    assert.equal(resolveBachesCelula("", known), null)
    assert.equal(resolveBachesCelula(undefined, known), null)
  })

  it("sin células conocidas → null aunque llegue un valor", () => {
    assert.equal(resolveBachesCelula("Alfa", []), null)
  })
})

describe("groupBachesByDay — tarea → día → bache", () => {
  it("agrupa por fecha con subtotales, orden cronológico", () => {
    const groups = groupBachesByDay([
      { date: "2026-08-25", from: "2026-08-25 09:05:00", to: "2026-08-25 09:30:00", seconds: 1500 },
      { date: "2026-08-24", from: "2026-08-24 10:05:00", to: "2026-08-24 10:20:00", seconds: 900 },
      { date: "2026-08-25", from: "2026-08-25 11:00:00", to: "2026-08-25 11:10:00", seconds: 600 },
    ])
    assert.deepEqual(
      groups.map((group) => group.date),
      ["2026-08-24", "2026-08-25"],
    )
    assert.equal(groups[0].totalSeconds, 900)
    assert.equal(groups[0].bacheCount, 1)
    assert.equal(groups[1].totalSeconds, 2100)
    assert.equal(groups[1].bacheCount, 2)
    // Orden interno del día preservado (cronológico de entrada).
    assert.deepEqual(
      groups[1].baches.map((bache) => bache.from),
      ["2026-08-25 09:05:00", "2026-08-25 11:00:00"],
    )
  })

  it("vacío → vacío", () => {
    assert.deepEqual(groupBachesByDay([]), [])
  })
})
