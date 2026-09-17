/**
 * Tormenta de pushes (M6/1688/Shipping, varios por tick) + timeline bajo demanda.
 *
 * Fija que:
 * 1. GATE DE FRESCURA (60s): con un payload derivado reciente, dos lecturas
 *    rápidas NO disparan trabajo de recompute/heal aunque `last_synced_at` sea
 *    posterior al `computed_at` (push no-op que estampa el sello sin cambiar
 *    datos). Se prueba por `computed_at` estable + mismo derivado servido.
 *    En el código viejo la segunda lectura caía al fallback completo y
 *    re-persistía el payload (este test falla ahí).
 * 2. TIMELINE MEMBER-SCOPED: `getTaskWindowsForDates` (vía
 *    `listSheetRowsByMemberAndDates`) devuelve ventanas byte-idénticas al
 *    camino viejo (`listSheetRowsByDates` + filtro en memoria) en un fixture
 *    multi-miembro, y el repo nuevo devuelve exactamente las filas del miembro
 *    en el mismo orden.
 *
 * Patrón node:test + temp-file libsql (tests/helpers/db.ts).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import {
  insertSheetRows,
  listSheetRowsByDates,
  listSheetRowsByMemberAndDates,
  replaceTaskSheetMembers,
} from "@/lib/db/repos/task-sheets"
import {
  getTaskSheetView,
  getTaskWindowsForDates,
  invalidateTaskSheetDerivedCache,
} from "@/lib/services/task-sheets"
import { mutate, query } from "@/lib/db/query"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

const SHEET_URL = "https://docs.google.com/spreadsheets/d/push-storm-gate/edit?gid=0"
const viewer = { id: "user-admin", role: "pm" as const }

async function seedUser(id: string, username: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    args: [id, username, "hash", "pm", null, new Date().toISOString()],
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

/** Snapshot comparable del derivado que consume la vista (rama unscoped). */
function snapshot(view: Awaited<ReturnType<typeof getTaskSheetView>>) {
  const normalize = (outer: Map<string, Map<string, unknown>>) =>
    JSON.stringify(
      [...outer.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, inner]) => [k, [...inner.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))]),
    )
  return {
    stats: normalize(view.stats as Map<string, Map<string, unknown>>),
    gapDetails: normalize(view.gapDetails as Map<string, Map<string, unknown>>),
    intensity: normalize(view.intensity as Map<string, Map<string, unknown>>),
  }
}

async function storedComputedAt(taskId: string): Promise<string> {
  const rows = await query<{ computed_at: string }>(
    "SELECT computed_at FROM task_sheet_derived WHERE task_id = ?",
    [taskId],
  )
  assert.ok(rows[0], "el payload derivado debe existir")
  return rows[0].computed_at
}

describe("gate de frescura 60s — lecturas rápidas no recomputan en tormenta de pushes", () => {
  it("segunda lectura con payload reciente no re-persiste (computed_at estable) aunque last_synced_at sea posterior", async () => {
    await seedUser("user-sup", "sup")
    const memberA = await seedMember("user-sup", "Ana Perez")
    const memberB = await seedMember("user-sup", "Bruno Diaz")
    const task = await insertTask("user-sup", { title: "Planilla Gate", sheetUrl: SHEET_URL })
    await replaceTaskSheetMembers(task.id, [
      { memberId: memberA, sheetUser: "ana.perez" },
      { memberId: memberB, sheetUser: "bruno.diaz" },
    ])
    await insertSheetRows(task.id, [
      // Ana 2026-08-10: gap 09:05→09:30 (25').
      { memberId: memberA, date: "2026-08-10", result: "done", timestampStart: "2026-08-10 09:00:00", timestampEnd: "2026-08-10 09:05:00", elapsedSeconds: 60, sortOrder: 1 },
      { memberId: memberA, date: "2026-08-10", result: "done", timestampStart: "2026-08-10 09:30:00", timestampEnd: "2026-08-10 09:35:00", elapsedSeconds: 90, sortOrder: 2 },
      // Bruno 2026-08-10: trabajo continuo.
      { memberId: memberB, date: "2026-08-10", result: "done", timestampStart: "2026-08-10 14:00:00", timestampEnd: "2026-08-10 14:20:00", elapsedSeconds: 60, sortOrder: 1 },
    ])

    // Primera lectura: camino completo + persiste el payload.
    invalidateTaskSheetDerivedCache(task.id)
    const first = await getTaskSheetView(viewer, task.id, undefined, { unscoped: true })
    assert.ok(first.gapDetails.size > 0)

    // Tormenta de pushes: un push no-op estampa `last_synced_at` sin cambiar
    // datos, así que el payload queda con `computed_at` anterior al sello pero
    // todavía reciente (30s < ventana de 60s).
    const now = new Date()
    const thirtyAgo = new Date(now.getTime() - 30_000).toISOString()
    await mutate("UPDATE task_sheet_derived SET computed_at = ? WHERE task_id = ?", [thirtyAgo, task.id])
    await mutate("UPDATE tasks SET last_synced_at = ? WHERE id = ?", [now.toISOString(), task.id])

    // Segunda lectura rápida (sin cache in-process: la decisión es la del
    // payload persistido, que es lo que el gate protege).
    invalidateTaskSheetDerivedCache(task.id)
    const before = await storedComputedAt(task.id)
    const second = await getTaskSheetView(viewer, task.id, undefined, { unscoped: true })
    const after = await storedComputedAt(task.id)

    // Sin trabajo de recompute/heal: el sello no se mueve…
    assert.equal(after, before)
    // …y se sirve el mismo derivado (no un fallback vacío ni recalculado).
    assert.deepEqual(snapshot(second), snapshot(first))
  })
})

describe("timeline member-scoped — paridad byte-idéntica con el filtro en memoria", () => {
  const DAY1 = "2026-08-10"
  const DAY2 = "2026-08-11"

  async function seedTwoMembers(): Promise<{ taskId: string; memberA: string; memberB: string }> {
    await seedUser("user-sup", "sup")
    const memberA = await seedMember("user-sup", "Ana Perez")
    const memberB = await seedMember("user-sup", "Bruno Diaz")
    const task = await insertTask("user-sup", { title: "Planilla Windows", sheetUrl: SHEET_URL })
    await replaceTaskSheetMembers(task.id, [
      { memberId: memberA, sheetUser: "ana.perez" },
      { memberId: memberB, sheetUser: "bruno.diaz" },
    ])
    await insertSheetRows(task.id, [
      // Ana DAY1: dos ventanas con gap 09:05→09:30 (25'). sortOrder a
      // propósito NO cronológico: las ventanas ordenan por timestampStart.
      { memberId: memberA, date: DAY1, result: "done", timestampStart: `${DAY1} 09:30:00`, timestampEnd: `${DAY1} 09:35:00`, elapsedSeconds: 60, sortOrder: 1 },
      { memberId: memberA, date: DAY1, result: "done", timestampStart: `${DAY1} 09:00:00`, timestampEnd: `${DAY1} 09:05:00`, elapsedSeconds: 60, sortOrder: 2 },
      // Fila sin timestamps: cuenta pero no abre ventana.
      { memberId: memberA, date: DAY1, result: "done", timestampStart: null, timestampEnd: null, elapsedSeconds: null, sortOrder: 3 },
      // Ana DAY2: ventana única.
      { memberId: memberA, date: DAY2, result: "done", timestampStart: `${DAY2} 10:00:00`, timestampEnd: `${DAY2} 10:10:00`, elapsedSeconds: 60, sortOrder: 1 },
      // Bruno DAY1: sus filas no deben filtrarse en las ventanas de Ana.
      { memberId: memberB, date: DAY1, result: "done", timestampStart: `${DAY1} 08:00:00`, timestampEnd: `${DAY1} 08:50:00`, elapsedSeconds: 60, sortOrder: 1 },
      { memberId: memberB, date: DAY1, result: "done", timestampStart: `${DAY1} 09:00:00`, timestampEnd: `${DAY1} 09:05:00`, elapsedSeconds: 60, sortOrder: 2 },
      // Bruno DAY2: día entero solo suyo.
      { memberId: memberB, date: DAY2, result: "done", timestampStart: `${DAY2} 15:00:00`, timestampEnd: `${DAY2} 15:20:00`, elapsedSeconds: 60, sortOrder: 1 },
    ])
    return { taskId: task.id, memberA, memberB }
  }

  /** Réplica exacta del camino viejo para UN miembro (repo sin scope + filtro). */
  async function legacyWindowsFor(
    taskId: string,
    memberId: string,
    dates: string[],
  ): Promise<Array<[string, Array<{ start: string; end: string }>]>> {
    const all = await listSheetRowsByDates(taskId, dates)
    const mine = all
      .filter((row) => row.memberId === memberId && row.timestampStart && row.timestampEnd)
      .sort((a, b) => (a.timestampStart! < b.timestampStart! ? -1 : a.timestampStart! > b.timestampStart! ? 1 : 0))
    const byDate = new Map<string, Array<{ start: string; end: string }>>()
    for (const row of mine) {
      let arr = byDate.get(row.date)
      if (!arr) {
        arr = []
        byDate.set(row.date, arr)
      }
      arr.push({ start: row.timestampStart!, end: row.timestampEnd! })
    }
    return [...byDate.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  }

  it("el repo scoped trae exactamente las filas del miembro en el mismo orden que el camino viejo", async () => {
    const { taskId, memberA } = await seedTwoMembers()
    const dates = [DAY1, DAY2]
    const scoped = await listSheetRowsByMemberAndDates(taskId, memberA, dates)
    const legacy = (await listSheetRowsByDates(taskId, dates)).filter((row) => row.memberId === memberA)
    assert.ok(scoped.length > 0)
    assert.deepEqual(scoped, legacy)
  })

  it("getTaskWindowsForDates devuelve ventanas byte-idénticas al camino viejo (multi-miembro)", async () => {
    const { taskId, memberA, memberB } = await seedTwoMembers()
    const dates = [DAY1, DAY2]

    for (const memberId of [memberA, memberB]) {
      const actual = await getTaskWindowsForDates(taskId, memberId, dates)
      const actualJson = JSON.stringify(
        [...actual.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      )
      assert.equal(actualJson, JSON.stringify(await legacyWindowsFor(taskId, memberId, dates)))
    }

    // Literales de Ana: DAY1 ordenado por inicio (no por sortOrder), sin la
    // fila sin timestamps; DAY2 con su ventana única; nada de Bruno.
    const ana = await getTaskWindowsForDates(taskId, memberA, dates)
    assert.deepEqual(ana.get(DAY1), [
      { start: `${DAY1} 09:00:00`, end: `${DAY1} 09:05:00` },
      { start: `${DAY1} 09:30:00`, end: `${DAY1} 09:35:00` },
    ])
    assert.deepEqual(ana.get(DAY2), [{ start: `${DAY2} 10:00:00`, end: `${DAY2} 10:10:00` }])
    const bruno = await getTaskWindowsForDates(taskId, memberB, dates)
    assert.deepEqual(bruno.get(DAY1), [
      { start: `${DAY1} 08:00:00`, end: `${DAY1} 08:50:00` },
      { start: `${DAY1} 09:00:00`, end: `${DAY1} 09:05:00` },
    ])
  })

  it("sin fechas devuelve vacío (igual que el camino viejo)", async () => {
    const { taskId, memberA } = await seedTwoMembers()
    assert.deepEqual(await getTaskWindowsForDates(taskId, memberA, []), new Map())
    assert.deepEqual(await listSheetRowsByMemberAndDates(taskId, memberA, []), [])
  })
})
