/**
 * Etapa 2 de la optimización de lecturas (2026-09-16): payload derivado de
 * planilla persistido + cobertura externa del rango en UNA query.
 *
 * PARIDAD: el payload debe servir EXACTAMENTE el mismo derivado que el camino
 * viejo (escaneo de filas), y el merge incremental del writer debe dar lo mismo
 * que recalcular todo. La verificación sobre la copia de producción está en el
 * reporte; acá quedan los tests de regresión con BD temp.
 *
 * "El render no toca task_sheet_rows": se prueba BORRANDO las filas de la tarea
 * (DB temp) después de poblar el payload — si el derivado sale idéntico, las
 * filas no se leyeron. Es más fuerte que contar queries y no monkey-patchea el
 * cliente libsql (hacerlo desestabiliza el binding nativo en Windows y mataba
 * el archivo bajo carga).
 *
 * Patrón node:test + temp-file libsql (tests/helpers/db.ts).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { insertMember } from "@/lib/db/repos/members"
import { getTaskById, insertTask, updateTaskById } from "@/lib/db/repos/tasks"
import {
  insertSheetRows,
  listStatsByDates,
  replaceTaskSheetMembers,
  getTaskSheetDerived,
  touchTaskSheetDerivedComputedAt,
  upsertTaskSheetDerived,
  upsertDayStatsBatch,
} from "@/lib/db/repos/task-sheets"
import {
  buildSheetDerivedFragments,
  getTaskSheetView,
  invalidateTaskSheetDerivedCache,
  mergeSheetDerivedPayload,
  parseSheetDerivedPayload,
  recomputeTaskSheetDates,
  type SheetDerivedPayload,
} from "@/lib/services/task-sheets"
import { buildDailyReport, getSupervisorRangeReport } from "@/lib/services/seguimiento"
import { listDeliveriesByRangeAndSchema, upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { listMembers } from "@/lib/db/repos/members"
import { mutate, query } from "@/lib/db/query"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

const SHEET_URL = "https://docs.google.com/spreadsheets/d/derived-072/edit?gid=0"
const viewer = { id: "user-admin", role: "pm" as const }

async function seedUser(id: string, username: string, role: "supervisor" | "pm", celula: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    args: [id, username, "hash", role, celula, new Date().toISOString()],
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
 * Tarea de planilla con 2 miembros × 3 fechas: gaps de distinta duración y un
 * resultado distinto de "done" para que el derivado tenga todos los casos
 * (stats multi-resultado, gapDetails, intensity).
 */
async function seedSheetTask(): Promise<{ taskId: string; memberA: string; memberB: string }> {
  await seedUser("user-sup", "sup", "supervisor", "M6")
  const memberA = await seedMember("user-sup", "Ana Perez")
  const memberB = await seedMember("user-sup", "Bruno Diaz")
  const task = await insertTask("user-sup", { title: "Planilla Derivada", sheetUrl: SHEET_URL })
  await replaceTaskSheetMembers(task.id, [
    { memberId: memberA, sheetUser: "ana.perez" },
    { memberId: memberB, sheetUser: "bruno.diaz" },
  ])
  const rows = [
    // Ana 2026-08-10: gap 09:05→09:30 (25') + acción corta + not_found.
    { memberId: memberA, date: "2026-08-10", result: "done", timestampStart: "2026-08-10 09:00:00", timestampEnd: "2026-08-10 09:05:00", elapsedSeconds: 60, sortOrder: 1 },
    { memberId: memberA, date: "2026-08-10", result: "done", timestampStart: "2026-08-10 09:30:00", timestampEnd: "2026-08-10 09:35:00", elapsedSeconds: 90, sortOrder: 2 },
    { memberId: memberA, date: "2026-08-10", result: "not_found", timestampStart: "2026-08-10 09:35:00", timestampEnd: "2026-08-10 09:36:00", elapsedSeconds: 30, sortOrder: 3 },
    // Ana 2026-08-11: gap 10:00→11:00 (60') + intra 40' (>=15' cuenta).
    { memberId: memberA, date: "2026-08-11", result: "done", timestampStart: "2026-08-11 09:00:00", timestampEnd: "2026-08-11 10:00:00", elapsedSeconds: 120, sortOrder: 1 },
    { memberId: memberA, date: "2026-08-11", result: "done", timestampStart: "2026-08-11 11:00:00", timestampEnd: "2026-08-11 11:40:00", elapsedSeconds: 300, sortOrder: 2 },
    // Bruno 2026-08-10: trabajo continuo (cobertura sin gaps).
    { memberId: memberB, date: "2026-08-10", result: "done", timestampStart: "2026-08-10 14:00:00", timestampEnd: "2026-08-10 14:20:00", elapsedSeconds: 60, sortOrder: 1 },
    { memberId: memberB, date: "2026-08-10", result: "done", timestampStart: "2026-08-10 14:20:00", timestampEnd: "2026-08-10 14:30:00", elapsedSeconds: 60, sortOrder: 2 },
    // Bruno 2026-08-12: gap 16:00→16:45 (45').
    { memberId: memberB, date: "2026-08-12", result: "done", timestampStart: "2026-08-12 15:55:00", timestampEnd: "2026-08-12 16:00:00", elapsedSeconds: 60, sortOrder: 1 },
    { memberId: memberB, date: "2026-08-12", result: "done", timestampStart: "2026-08-12 16:45:00", timestampEnd: "2026-08-12 16:50:00", elapsedSeconds: 60, sortOrder: 2 },
  ]
  await insertSheetRows(task.id, rows)
  // Stats persistidos de las fechas (mismo shape que el writer produce; acá
  // alcanza con que existan para que el derivado tenga stats multi-resultado).
  await upsertDayStatsBatch([
    { taskId: task.id, memberId: memberA, date: "2026-08-10", result: "done", count: 2, timeStats: { avgElapsedSeconds: 75, minElapsedSeconds: 60, maxElapsedSeconds: 90, rowsWithElapsed: 2 } },
    { taskId: task.id, memberId: memberA, date: "2026-08-10", result: "not_found", count: 1, timeStats: { avgElapsedSeconds: 30, minElapsedSeconds: 30, maxElapsedSeconds: 30, rowsWithElapsed: 1 } },
    { taskId: task.id, memberId: memberB, date: "2026-08-10", result: "done", count: 2 },
  ])
  return { taskId: task.id, memberA, memberB }
}

/** Snapshot comparable del derivado que consume la vista. */
function snapshot(view: Awaited<ReturnType<typeof getTaskSheetView>>) {
  const normalize = (outer: Map<string, Map<string, unknown>>) =>
    JSON.stringify(
      [...outer.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, inner]) => [k, [...inner.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))]),
    )
  return {
    stats: normalize(view.stats as Map<string, Map<string, unknown>>),
    elapsed: normalize(view.elapsed as Map<string, Map<string, unknown>>),
    gaps: normalize(view.gaps as Map<string, Map<string, unknown>>),
    gapDetails: normalize(view.gapDetails as Map<string, Map<string, unknown>>),
    intensity: normalize(view.intensity as Map<string, Map<string, unknown>>),
  }
}

async function storedPayload(taskId: string): Promise<{ payload: SheetDerivedPayload | null; computedAt: string }> {
  const rows = await query<{ payload: string; computed_at: string }>(
    "SELECT payload, computed_at FROM task_sheet_derived WHERE task_id = ?",
    [taskId],
  )
  return { payload: rows[0] ? parseSheetDerivedPayload(rows[0].payload) : null, computedAt: rows[0]?.computed_at ?? "" }
}

describe("payload derivado — ciclo de vida (render, writer, fallback, frescura)", () => {
  it("restampa un no-op solo si la versión de contenido sigue igual", async () => {
    await seedUser("user-sup", "sup", "supervisor", "M6")
    const task = await insertTask("user-sup", { title: "T1" })
    await upsertTaskSheetDerived(task.id, "{}", 120, "2026-09-01T00:00:00.000Z")
    const sourceVersion = (await getTaskById(task.id))!.sheetContentVersion!

    await touchTaskSheetDerivedComputedAt(task.id, sourceVersion, "2026-09-01T00:05:00.000Z")
    assert.equal((await getTaskSheetDerived(task.id))?.computed_at, "2026-09-01T00:05:00.000Z")

    await updateTaskById(task.id, { title: "T2" })
    await touchTaskSheetDerivedComputedAt(task.id, sourceVersion, "2026-09-01T00:10:00.000Z")
    assert.equal((await getTaskSheetDerived(task.id))?.computed_at, "2026-09-01T00:05:00.000Z")
  })

  it("el render puebla el payload; con las filas BORRADAS el derivado sale igual (no lee task_sheet_rows)", async () => {
    const { taskId } = await seedSheetTask()

    // Primer render (sin payload): camino viejo (escanea filas) + persiste.
    invalidateTaskSheetDerivedCache(taskId)
    const first = await getTaskSheetView(viewer, taskId, undefined, { unscoped: true })
    assert.ok((await storedPayload(taskId)).payload)

    // Prueba directa: se borran las filas de la tarea y el segundo render tiene
    // que devolver EXACTAMENTE el mismo derivado (⇒ no las leyó).
    await mutate("DELETE FROM task_sheet_rows WHERE task_id = ?", [taskId])
    invalidateTaskSheetDerivedCache(taskId)
    const second = await getTaskSheetView(viewer, taskId, undefined, { unscoped: true })
    assert.deepEqual(snapshot(second), snapshot(first))
    // Y sin payload el camino viejo sí depende de las filas (queda vacío).
    await mutate("DELETE FROM task_sheet_derived WHERE task_id = ?", [taskId])
    invalidateTaskSheetDerivedCache(taskId)
    const withoutRows = await getTaskSheetView(viewer, taskId, undefined, { unscoped: true })
    assert.notDeepEqual(snapshot(withoutRows), snapshot(first))
    assert.equal(withoutRows.gapDetails.size, 0)
  })

  it("tolerancia cambiada invalida el payload derivado y lo re-estampa (R1.4)", async () => {
    const { taskId } = await seedSheetTask()
    invalidateTaskSheetDerivedCache(taskId)
    await getTaskSheetView(viewer, taskId, undefined, { unscoped: true })
    assert.equal((await storedPayload(taskId)).payload?.maxGapToleranceSeconds, 120)

    // Cambiar SOLO la tolerancia (el umbral de bache no se toca) debe invalidar:
    // si el payload se sirviera viejo, seguiría sellado con 120.
    await updateTaskById(taskId, { maxGapToleranceSeconds: 300 })
    invalidateTaskSheetDerivedCache(taskId)
    await getTaskSheetView(viewer, taskId, undefined, { unscoped: true })
    assert.equal((await storedPayload(taskId)).payload?.maxGapToleranceSeconds, 300)
    // El umbral de bache del sello sigue siendo el mismo (no se tocó).
    assert.equal((await storedPayload(taskId)).payload?.gapThresholdSeconds, 120)
  })

  it("el writer mergea SOLO las fechas afectadas y mantiene la paridad con el recálculo completo", async () => {
    const { taskId, memberA } = await seedSheetTask()
    const task = await getTaskById(taskId)
    assert.ok(task)

    // Payload inicial (camino viejo) + snapshot de referencia.
    invalidateTaskSheetDerivedCache(taskId)
    const before = snapshot(await getTaskSheetView(viewer, taskId, undefined, { unscoped: true }))

    // Nueva fila en UNA fecha: el writer recomputa esa fecha y mergea.
    await insertSheetRows(taskId, [
      { memberId: memberA, date: "2026-08-10", result: "done", timestampStart: "2026-08-10 20:00:00", timestampEnd: "2026-08-10 20:05:00", elapsedSeconds: 60, sortOrder: 4 },
    ])
    await recomputeTaskSheetDates(task, ["2026-08-10"], { syncStamp: "2026-09-16T10:00:00.000Z" })

    const merged = await storedPayload(taskId)
    assert.ok(merged.payload)
    assert.equal(merged.computedAt, "2026-09-16T10:00:00.000Z")
    // El merge conservó las otras fechas del detalle (2026-08-11 y 2026-08-12
    // siguen) y reemplazó 2026-08-10 con los stats frescos (con gaps).
    const detailDates = new Set(merged.payload.gapDetails.map((entry) => entry.date))
    assert.ok(detailDates.has("2026-08-11"))
    assert.ok(detailDates.has("2026-08-12"))
    const day10 = merged.payload.stats.filter((stat) => stat.date === "2026-08-10" && stat.result === "done")
    assert.ok(
      day10.some((stat) => (stat.gapCount ?? 0) > 0),
      `la fecha afectada debe traer gaps frescos · payloadStats=${JSON.stringify(merged.payload.stats)}`,
    )

    // Y el resultado es EXACTAMENTE el del recálculo completo (sin payload).
    invalidateTaskSheetDerivedCache(taskId)
    const fromPayload = snapshot(await getTaskSheetView(viewer, taskId, undefined, { unscoped: true }))
    await mutate("DELETE FROM task_sheet_derived WHERE task_id = ?", [taskId])
    invalidateTaskSheetDerivedCache(taskId)
    const fullCompute = snapshot(await getTaskSheetView(viewer, taskId, undefined, { unscoped: true }))
    assert.deepEqual(fromPayload, fullCompute)
    // La fecha afectada cambió respecto del snapshot previo (la fila nueva entra).
    assert.notDeepEqual(fromPayload.gapDetails, before.gapDetails)
  })

  it("fallback: payload ausente o JSON roto → recalcula igual que siempre y lo re-persiste", async () => {
    const { taskId } = await seedSheetTask()
    invalidateTaskSheetDerivedCache(taskId)
    const expected = snapshot(await getTaskSheetView(viewer, taskId, undefined, { unscoped: true }))

    for (const broken of ["", "{no-json", JSON.stringify({ version: 99 }), JSON.stringify({ version: 1 })]) {
      await mutate("UPDATE task_sheet_derived SET payload = ? WHERE task_id = ?", [broken, taskId])
      invalidateTaskSheetDerivedCache(taskId)
      const view = await getTaskSheetView(viewer, taskId, undefined, { unscoped: true })
      assert.deepEqual(snapshot(view), expected, `payload roto "${broken.slice(0, 12)}" debe recalcular`)
      assert.ok((await storedPayload(taskId)).payload, "y re-persistir el payload sano")
    }
  })

  it("frescura: un sync posterior al computed_at fuerza el recálculo (no sirve el payload viejo)", async () => {
    const { taskId } = await seedSheetTask()
    invalidateTaskSheetDerivedCache(taskId)
    const expected = snapshot(await getTaskSheetView(viewer, taskId, undefined, { unscoped: true }))
    assert.ok((await storedPayload(taskId)).payload)

    // Payload "viejo" + sello de sync posterior + filas borradas: si sirviera el
    // payload el derivado seguiría completo; si recalcula (leyendo filas), sale
    // vacío. Es la prueba de que el sello manda.
    await mutate("UPDATE task_sheet_derived SET computed_at = ? WHERE task_id = ?", ["2000-01-01T00:00:00.000Z", taskId])
    await mutate("UPDATE tasks SET last_synced_at = ? WHERE id = ?", ["2999-01-01T00:00:00.000Z", taskId])
    await mutate("DELETE FROM task_sheet_rows WHERE task_id = ?", [taskId])
    invalidateTaskSheetDerivedCache(taskId)
    const stale = await getTaskSheetView(viewer, taskId, undefined, { unscoped: true })
    assert.notDeepEqual(snapshot(stale), expected)
    assert.equal(stale.gapDetails.size, 0)
  })

  it("umbral cambiado o roster de la planilla cambiado invalidan el payload", async () => {
    const { taskId, memberB } = await seedSheetTask()
    invalidateTaskSheetDerivedCache(taskId)
    const expected = snapshot(await getTaskSheetView(viewer, taskId, undefined, { unscoped: true }))

    // 1) Umbral distinto ⇒ el derivado se recalcula y re-estampa. Desde
    //    rework-baches R1.3 el piso del derivado es `BACHE_MIN_SECONDS` (el
    //    legacy ya no eleva el piso), así que los detalles SERVIDOS quedan
    //    iguales; lo que cambia es el sello persistido del payload.
    await updateTaskById(taskId, { gapThresholdSeconds: 3600 })
    invalidateTaskSheetDerivedCache(taskId)
    const withOtherThreshold = await getTaskSheetView(viewer, taskId, undefined, { unscoped: true })
    assert.deepEqual(snapshot(withOtherThreshold), expected, "el piso único no depende del umbral legacy (R1.3)")
    const storedAfterThreshold = await storedPayload(taskId)
    assert.equal(storedAfterThreshold.payload?.gapThresholdSeconds, 3600, "el payload se re-estampó con el umbral nuevo")
    await updateTaskById(taskId, { gapThresholdSeconds: 120 })

    // 2) Roster de la planilla cambiado (miembro deslinkeado) ⇒ recalcula en vez
    //    de servir un payload con members que ya no están.
    await replaceTaskSheetMembers(taskId, [{ memberId: memberB, sheetUser: "bruno.diaz" }])
    invalidateTaskSheetDerivedCache(taskId)
    const rosterChanged = await getTaskSheetView(viewer, taskId, undefined, { unscoped: true })
    assert.notDeepEqual(snapshot(rosterChanged), expected)
    assert.deepEqual((await storedPayload(taskId)).payload?.memberIds, [memberB])
  })
})

describe("mergeSheetDerivedPayload — unidades puras", () => {
  it("reemplaza las fechas afectadas y conserva el resto (stats ordenadas igual que el repo)", () => {
    const base: SheetDerivedPayload = {
      version: 1,
      gapThresholdSeconds: 120,
      memberIds: ["m1"],
      stats: [
        { taskId: "t", memberId: "m1", date: "2026-08-10", result: "done", count: 1 },
        { taskId: "t", memberId: "m1", date: "2026-08-11", result: "done", count: 2 },
      ],
      gapDetails: [{ memberId: "m1", date: "2026-08-10", gaps: [{ from: "a", to: "b", seconds: 600 }] }],
      intensity: [{ memberId: "m1", date: "2026-08-10", value: 50 }],
    }
    const fragments = buildSheetDerivedFragments([], [
      { taskId: "t", memberId: "m1", date: "2026-08-10", result: "done", count: 9 },
      { taskId: "t", memberId: "m1", date: "2026-08-10", result: "not_found", count: 3 },
    ])
    const merged = mergeSheetDerivedPayload(base, fragments, new Set(["2026-08-10"]), 120, ["m1"])
    assert.deepEqual(
      merged.stats.map((stat) => `${stat.date}|${stat.result}|${stat.count}`),
      ["2026-08-10|done|9", "2026-08-10|not_found|3", "2026-08-11|done|2"],
    )
    // La fecha afectada sin gaps nuevos queda sin entrada (no arrastra la vieja).
    assert.deepEqual(merged.gapDetails, [])
    assert.deepEqual(merged.intensity, [])
    assert.deepEqual(merged.memberIds, ["m1"])
  })

  it("listStatsByDates devuelve el mismo shape/orden que listStatsAllTime para esas fechas", async () => {
    const { taskId } = await seedSheetTask()
    invalidateTaskSheetDerivedCache(taskId)
    await getTaskSheetView(viewer, taskId, undefined, { unscoped: true })
    const dates = (
      await query<{ date: string }>("SELECT DISTINCT date FROM task_daily_stats WHERE task_id = ? ORDER BY date", [taskId])
    ).map((row) => row.date)
    const byDates = await listStatsByDates(taskId, dates)
    const allTime = await query<{ member_id: string; date: string; result: string }>(
      `SELECT member_id, date, result FROM task_daily_stats
       WHERE task_id = ? AND member_id IN (SELECT member_id FROM task_sheet_members WHERE task_id = ?)
       ORDER BY date, member_id, result`,
      [taskId, taskId],
    )
    assert.deepEqual(
      byDates.map((stat) => `${stat.date}|${stat.memberId}|${stat.result}`),
      allTime.map((row) => `${row.date}|${row.member_id}|${row.result}`),
    )
  })
})

describe("Tarea 2 — cobertura externa del rango en UNA query", () => {
  const DAY1 = "2026-09-08"
  const DAY2 = "2026-09-09"

  async function seedRotation(): Promise<void> {
    const personId = "juan.rotacion"
    await seedUser("user-sup", "sup", "supervisor", "M6")
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
      args: [personId, personId, "Juan Rotacion", new Date().toISOString()],
    })
    await db.execute({
      sql: "INSERT INTO members (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at) VALUES (?, ?, ?, ?, '', '#0a84ff', 'active', '2026-01-01', NULL, 30, NULL, '2026-01-01')",
      args: ["member-juan", "user-sup", personId, "Juan Rotacion"],
    })
    await upsertInitiative({ schemaId: "sch-a", name: "Iniciativa A" })
    await upsertInitiative({ schemaId: "sch-b", name: "Iniciativa B" })
    // A: dos días con hueco 09:05→09:50 y trabajo en B dentro del hueco.
    let eventId = 900
    for (const day of [DAY1, DAY2]) {
      await upsertDelivery({ eventId: eventId++, schemaId: "sch-a", taskId: "a1", rpcUsername: personId, rpcFullName: "Juan Rotacion", submittedAt: `${day}T12:05:00.000Z`, durationSeconds: 60 })
      await upsertDelivery({ eventId: eventId++, schemaId: "sch-a", taskId: "a2", rpcUsername: personId, rpcFullName: "Juan Rotacion", submittedAt: `${day}T12:51:00.000Z`, durationSeconds: 60 })
      await upsertDelivery({ eventId: eventId++, schemaId: "sch-b", taskId: "b1", rpcUsername: personId, rpcFullName: "Juan Rotacion", submittedAt: `${day}T12:30:00.000Z`, durationSeconds: 15 * 60 })
    }
  }

  it("el rango trae la cobertura en UNA query y el resultado es idéntico al cálculo día por día", async () => {
    await seedRotation()
    const roster = await listMembers("user-sup")
    const deliveries = await listDeliveriesByRangeAndSchema(DAY1, DAY2, "sch-a")

    // Camino NUEVO: reporte de rango (cobertura del rango preloadada).
    const range = await getSupervisorRangeReport("user-sup", DAY1, DAY2, "sch-a")
    assert.equal(range.days.length, 2)

    // Camino VIEJO equivalente: buildDailyReport por día SIN preload externo
    // (cada día consulta su cobertura por su cuenta).
    for (const day of range.days) {
      const legacy = await buildDailyReport(
        roster,
        deliveries.filter((d) => d.art_date === day.artDate),
        [],
        day.artDate,
        "sch-a",
      )
      const dayFromRange = range.days.find((d) => d.artDate === day.artDate)
      assert.ok(dayFromRange)
      assert.deepEqual(
        JSON.stringify(dayFromRange.timelines),
        JSON.stringify(legacy.timelines),
        `timelines del ${day.artDate} deben ser idénticas`,
      )
    }

    // Y la cobertura externa está presente (marca el hueco cubierto por B).
    const first = range.days[0]!
    const timeline = Object.values(first.timelines)[0]
    assert.ok(timeline)
    assert.ok(timeline.gaps.some((gap) => (gap.coveredByInitiative?.length ?? 0) > 0))
  })
})
