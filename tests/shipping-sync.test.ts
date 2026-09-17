/**
 * Shipping — sync CSV pull + reglas de negocio (TEMP DBs only, tests/helpers/db).
 *
 * La hoja real trae hora sola (START_TIME/FINISH_TIME `H:MM:SS`, sin fecha),
 * IS_COMPLETED `TRUE`/`FALSE`, TIME_PER_TASK duración `H:MM:SS` y Fecha
 * `D/M/YYYY` sin ceros — ej. `ana.videla,TRUE,10:06:36,10:07:16,0:00:40,17/9/2026`.
 *
 * Cubre (patrón `tests/m6-mirror-push-parity.test.ts`, sin tocar prod):
 * - Las 2 filas reales: 2 rows `done` para ana.videla el 2026-09-17, elapsed
 *   40s+58s calculado de inicio→fin (los timestamps mandan sobre
 *   TIME_PER_TASK: 58s reales vs `0:00:57` de la hoja), gap de 32s entre el
 *   fin (10:07:16) y el inicio siguiente (10:07:48) por debajo del piso (sin
 *   bache, con cobertura) y timeline con 2 intervalos.
 * - IS_COMPLETED=FALSE se skipea en silencio (gate truthy).
 * - TIME_PER_TASK SOLO como fallback (sin timestamps → 90s; inválido →
 *   elapsed null pero la fila igual cuenta `done`).
 * - Par same-day como M6 (cross-day → skip) y Fecha distinta al START →
 *   manda START_TIME.
 * - Mapa de columnas con `results: []` permitido SOLO para Shipping; una
 *   tarea NO-Shipping sin resultados sigue en skip silencioso como antes y
 *   `sheetColumnMapToJson` con `results: []` sigue fallando para el resto.
 *
 * Zero writes to data/tracker.db: every case runs on a fresh temp file.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { insertMember } from "@/lib/db/repos/members"
import { getTaskById, insertTask } from "@/lib/db/repos/tasks"
import { listAllSheetRows, listStatsAllTime, replaceTaskSheetMembers, upsertDayStat } from "@/lib/db/repos/task-sheets"
import {
  getTaskSheetView,
  getTaskWindowsForDates,
  isCompletedTruthy,
  isShippingTask,
  parseDurationSeconds,
  syncTaskSheet,
} from "@/lib/services/task-sheets"
import { sheetColumnMapToJson } from "@/lib/services/tasks"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', NULL, ?)",
    args: [id, username, "hash", new Date().toISOString()],
  })
}

async function seedAna(): Promise<string> {
  const member = await insertMember("user-a", {
    name: "Ana Videla",
    role: "",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt: "2026-01-01",
  })
  return member.id
}

function stubSheetCsv(csv: string): () => void {
  const original = globalThis.fetch
  globalThis.fetch = (async () => new Response(csv, { status: 200 })) as typeof fetch
  return () => {
    globalThis.fetch = original
  }
}

const SHIPPING_HEADER = "USER_ID,IS_COMPLETED,START_TIME,FINISH_TIME,TIME_PER_TASK,Fecha"
const SHEET_URL = "https://docs.google.com/spreadsheets/d/shipping-1/edit?gid=0"

function shippingCsv(lines: string[]): string {
  return [SHIPPING_HEADER, ...lines].join("\n")
}

describe("Shipping sync — filas reales IS_COMPLETED + hora sola (temp DB)", () => {
  it("2 rows done para ana.videla el 2026-09-17, elapsed de timestamps, gap 32s bajo el piso", async () => {
    await seedUser("user-a", "sup-a")
    const memberId = await seedAna()
    const task = await insertTask("user-a", { title: "Shipping", sheetUrl: SHEET_URL })
    const restore = stubSheetCsv(
      shippingCsv([
        "ana.videla,TRUE,10:06:36,10:07:16,0:00:40,17/9/2026",
        "ana.videla,TRUE,10:07:48,10:08:46,0:00:57,17/9/2026",
        "ana.videla,FALSE,11:00:00,11:01:00,0:01:00,17/9/2026",
      ]),
    )
    const summary = await syncTaskSheet(task.id)
    restore()

    assert.equal(summary.totalRows, 3)
    assert.equal(summary.countedRows, 2)
    assert.equal(summary.byResult.done, 2)

    const rows = (await listAllSheetRows(task.id)).sort((a, b) =>
      (a.timestampStart ?? "").localeCompare(b.timestampStart ?? ""),
    )
    assert.equal(rows.length, 2)
    for (const row of rows) {
      assert.equal(row.result, "done")
      assert.equal(row.date, "2026-09-17")
      assert.equal(row.memberId, memberId)
    }
    assert.equal(rows[0].timestampStart, "2026-09-17 10:06:36")
    assert.equal(rows[0].timestampEnd, "2026-09-17 10:07:16")
    assert.equal(rows[0].elapsedSeconds, 40)
    assert.equal(rows[1].timestampStart, "2026-09-17 10:07:48")
    assert.equal(rows[1].timestampEnd, "2026-09-17 10:08:46")
    // Los timestamps mandan: 58s reales, no los 57s de TIME_PER_TASK.
    assert.equal(rows[1].elapsedSeconds, 58)

    const stats = await listStatsAllTime(task.id, [memberId])
    const done = stats.find((s) => s.result === "done" && s.date === "2026-09-17")
    assert.ok(done)
    assert.equal(done.count, 2)
    assert.equal(done.avgElapsedSeconds, 49)
    assert.equal(done.minElapsedSeconds, 40)
    assert.equal(done.maxElapsedSeconds, 58)
    // Gap 10:07:16 → 10:07:48 = 32s, por debajo del piso: sin bache pero con
    // cobertura (la timeline cubre la jornada trabajada).
    assert.equal(done.gapCount ?? 0, 0)
    assert.equal(done.coverageStart, "2026-09-17 10:06:36")
    assert.equal(done.coverageEnd, "2026-09-17 10:08:46")

    // Timeline con 2 intervalos.
    const windows = await getTaskWindowsForDates(task.id, memberId, ["2026-09-17"])
    const day = windows.get("2026-09-17") ?? []
    assert.equal(day.length, 2)
    assert.equal(day[0].start, "2026-09-17 10:06:36")
    assert.equal(day[0].end, "2026-09-17 10:07:16")
    assert.equal(day[1].start, "2026-09-17 10:07:48")
    assert.equal(day[1].end, "2026-09-17 10:08:46")
  })

  it("con mapa de columnas (results []) cuenta igual que legacy", async () => {
    await seedUser("user-a", "sup-a")
    await seedAna()
    const task = await insertTask("user-a", {
      title: "Shipping",
      sheetUrl: SHEET_URL,
      sheetColumnMap: sheetColumnMapToJson(
        {
          user: "USER_ID",
          date: "Fecha",
          status: "IS_COMPLETED",
          results: [],
          timestampStart: "START_TIME",
          timestampEnd: "FINISH_TIME",
          detail: null,
          offeringAtt: null,
          rivalAtt: null,
        },
        "Shipping",
      ),
    })
    const restore = stubSheetCsv(
      shippingCsv([
        "ana.videla,TRUE,10:06:36,10:07:16,0:00:40,17/9/2026",
        "ana.videla,TRUE,10:07:48,10:08:46,0:00:57,17/9/2026",
      ]),
    )
    const summary = await syncTaskSheet(task.id)
    restore()
    assert.equal(summary.countedRows, 2)
    const rows = await listAllSheetRows(task.id)
    assert.equal(rows.length, 2)
    assert.ok(rows.every((r) => r.result === "done" && r.date === "2026-09-17"))
    assert.deepEqual(
      rows.map((r) => r.elapsedSeconds).sort((a, b) => (a ?? 0) - (b ?? 0)),
      [40, 58],
    )
  })

  it("TIME_PER_TASK solo fallback; cross-day skip; Fecha distinta → manda START", async () => {
    await seedUser("user-a", "sup-a")
    await seedAna()
    const task = await insertTask("user-a", { title: "Shipping", sheetUrl: SHEET_URL })
    const restore = stubSheetCsv(
      shippingCsv([
        // Sin timestamps → fallback TIME_PER_TASK (90s).
        "ana.videla,TRUE,,,0:01:30,17/9/2026",
        // Sin timestamps y duración inválida → elapsed null, igual done.
        "ana.videla,TRUE,,,no parsea,17/9/2026",
        // Par cross-day → skip (same-day como M6).
        "ana.videla,TRUE,17/9/2026 23:55:00,18/9/2026 00:05:00,0:10:00,17/9/2026",
        // Fecha distinta al START → manda START (día 18).
        "ana.videla,TRUE,18/9/2026 10:00:00,18/9/2026 10:01:00,0:01:00,17/9/2026",
      ]),
    )
    const summary = await syncTaskSheet(task.id)
    restore()
    assert.equal(summary.totalRows, 4)
    assert.equal(summary.countedRows, 3)

    const rows = await listAllSheetRows(task.id)
    assert.equal(rows.length, 3)
    const fallback = rows.find((r) => r.elapsedSeconds === 90)
    assert.ok(fallback)
    assert.equal(fallback.date, "2026-09-17")
    assert.equal(fallback.timestampStart, null)
    assert.equal(fallback.timestampEnd, null)
    assert.equal(fallback.result, "done")
    const noElapsed = rows.find((r) => r.elapsedSeconds === null)
    assert.ok(noElapsed)
    assert.equal(noElapsed.result, "done")
    assert.equal(noElapsed.date, "2026-09-17")
    const moved = rows.find((r) => r.date === "2026-09-18")
    assert.ok(moved)
    assert.equal(moved.timestampStart, "2026-09-18 10:00:00")
    assert.equal(moved.timestampEnd, "2026-09-18 10:01:00")
    assert.equal(moved.elapsedSeconds, 60)
  })
})

describe("Shipping — lo demás no cambia (temp DB)", () => {
  it("tarea NO-Shipping sin resultados: skip silencioso como antes", async () => {
    await seedUser("user-a", "sup-a")
    await seedAna()
    const task = await insertTask("user-a", { title: "Ventas", sheetUrl: SHEET_URL })
    const restore = stubSheetCsv(
      shippingCsv([
        "ana.videla,TRUE,10:06:36,10:07:16,0:00:40,17/9/2026",
        "ana.videla,TRUE,10:07:48,10:08:46,0:00:57,17/9/2026",
      ]),
    )
    const summary = await syncTaskSheet(task.id)
    restore()
    // El gate clásico exige done/completed: "TRUE" no pasa y no hay columna
    // de resultados — cero filas contadas, como antes de Shipping.
    assert.equal(summary.countedRows, 0)
    assert.equal((await listAllSheetRows(task.id)).length, 0)
    assert.ok(summary.warning)
  })

  it("sheetColumnMapToJson: results [] solo para Shipping", () => {
    const map = {
      user: "USER_ID",
      date: "Fecha",
      status: "IS_COMPLETED",
      results: [],
      timestampStart: "START_TIME",
      timestampEnd: "FINISH_TIME",
      detail: null,
      offeringAtt: null,
      rivalAtt: null,
    }
    assert.throws(() => sheetColumnMapToJson(map, "Ventas"), /al menos un resultado/)
    assert.throws(() => sheetColumnMapToJson(map), /al menos un resultado/)
    const json = sheetColumnMapToJson(map, "Shipping")
    assert.ok(json)
    assert.deepEqual(JSON.parse(json).results, [])
  })

  it("isShippingTask solo título shipping; isCompletedTruthy; parseDurationSeconds", () => {
    assert.equal(isShippingTask({ title: "Shipping" }), true)
    assert.equal(isShippingTask({ title: " shipping " }), true)
    assert.equal(isShippingTask({ title: "SHIPPING" }), true)
    assert.equal(isShippingTask({ title: "M6" }), false)
    assert.equal(isShippingTask({ title: "Shipping 2" }), false)
    assert.equal(isShippingTask({ title: "" }), false)

    for (const value of [
      "TRUE",
      "true",
      " True ",
      "1",
      "done",
      "Completed",
      "yes",
      "YES",
      "si",
      "sí",
      "Sí",
      "y",
      "T",
      "verdadero",
      "VERDADERO",
    ]) {
      assert.equal(isCompletedTruthy(value), true, value)
    }
    for (const value of ["", "  ", "FALSE", "false", "0", "pending", "no", "donee", "2", undefined, null]) {
      assert.equal(isCompletedTruthy(value), false, String(value))
    }

    assert.equal(parseDurationSeconds("0:00:40"), 40)
    assert.equal(parseDurationSeconds("0:00:57"), 57)
    assert.equal(parseDurationSeconds("1:02:03"), 3723)
    assert.equal(parseDurationSeconds("00:57"), 57)
    assert.equal(parseDurationSeconds("90"), 90)
    assert.equal(parseDurationSeconds(" 0:01:30 "), 90)
    assert.equal(parseDurationSeconds("abc"), null)
    assert.equal(parseDurationSeconds(""), null)
    assert.equal(parseDurationSeconds("0:00:00"), null)
    assert.equal(parseDurationSeconds("1:2:3:4"), null)
  })
})

describe("Shipping — validación estricta del mapa (temp DB)", () => {
  const RESULT_MSG = "Para Shipping, IS_COMPLETED va en Estado, no en Resultado: desmapeá la columna de resultado."
  const STATUS_MSG = "Para Shipping mapeá Estado → IS_COMPLETED."
  const TIMESTAMPS_MSG = "Para Shipping mapeá inicio/fin → START_TIME / FINISH_TIME."

  function baseMap(): {
    user: string
    date: string
    status: string | null
    results: string[]
    timestampStart: string | null
    timestampEnd: string | null
    detail: null
    offeringAtt: null
    rivalAtt: null
  } {
    return {
      user: "USER_ID",
      date: "Fecha",
      status: "IS_COMPLETED",
      results: [],
      timestampStart: "START_TIME",
      timestampEnd: "FINISH_TIME",
      detail: null,
      offeringAtt: null,
      rivalAtt: null,
    }
  }

  function throwsExact(fn: () => unknown, message: string): void {
    try {
      fn()
    } catch (error) {
      assert.equal(error instanceof Error ? error.message : String(error), message)
      return
    }
    assert.fail(`esperaba throw con ${JSON.stringify(message)}`)
  }

  it("mapa correcto pasa y persiste los 5 roles", () => {
    const json = sheetColumnMapToJson(baseMap(), "Shipping")
    assert.ok(json)
    const parsed = JSON.parse(json)
    assert.equal(parsed.user, "USER_ID")
    assert.equal(parsed.date, "Fecha")
    assert.equal(parsed.status, "IS_COMPLETED")
    assert.equal(parsed.timestampStart, "START_TIME")
    assert.equal(parsed.timestampEnd, "FINISH_TIME")
    assert.deepEqual(parsed.results, [])
  })

  it("results no vacío → throw (IS_COMPLETED va en Estado)", () => {
    throwsExact(() => sheetColumnMapToJson({ ...baseMap(), results: ["IS_COMPLETED"] }, "Shipping"), RESULT_MSG)
  })

  it("sin status → throw (mapeá Estado)", () => {
    throwsExact(() => sheetColumnMapToJson({ ...baseMap(), status: null }, "Shipping"), STATUS_MSG)
    throwsExact(() => sheetColumnMapToJson({ ...baseMap(), status: "  " }, "Shipping"), STATUS_MSG)
  })

  it("sin inicio o fin → throw (mapeá inicio/fin)", () => {
    throwsExact(() => sheetColumnMapToJson({ ...baseMap(), timestampStart: null }, "Shipping"), TIMESTAMPS_MSG)
    throwsExact(() => sheetColumnMapToJson({ ...baseMap(), timestampEnd: " " }, "Shipping"), TIMESTAMPS_MSG)
  })

  it("el mapeo malo histórico (IS_COMPLETED en resultado) falla ruidoso en el sync", async () => {
    await seedUser("user-a", "sup-a")
    await seedAna()
    // Mapa crudo a mano (bypasea sheetColumnMapToJson, que ya lo rechaza):
    // el diagnóstico original — results con IS_COMPLETED, sin estado ni
    // timestamps — debe fallar en el sync con el mensaje exacto y quedar en
    // last_sync_error en vez de producir vistas vacías en silencio.
    const badMap = JSON.stringify({
      user: "USER_ID",
      date: "Fecha",
      status: null,
      results: ["IS_COMPLETED"],
      timestampStart: null,
      timestampEnd: null,
      detail: null,
      offeringAtt: null,
      rivalAtt: null,
      combineResults: false,
    })
    const task = await insertTask("user-a", { title: "Shipping", sheetUrl: SHEET_URL, sheetColumnMap: badMap })
    const restore = stubSheetCsv(
      shippingCsv(["ana.videla,TRUE,10:06:36,10:07:16,0:00:40,17/9/2026"]),
    )
    await assert.rejects(() => syncTaskSheet(task.id), new RegExp(RESULT_MSG.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    restore()
    const after = await getTaskById(task.id)
    assert.ok(after?.lastSyncError?.includes("IS_COMPLETED va en Estado"))
  })
})

describe("getTaskSheetView — globalRoster con rango de server (temp DB)", () => {
  it("sin flag el supervisor ve solo su roster; con globalRoster ve a todos (stats acotados al rango)", async () => {
    await seedUser("user-a", "sup-a")
    await seedUser("user-b", "sup-b")
    const memberA = await insertMember("user-a", {
      name: "Ana Videla",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
    const memberB = await insertMember("user-b", {
      name: "Beto Gomez",
      role: "",
      displayColor: "#14b8a6",
      status: "active",
      joinedAt: "2026-01-01",
    })
    const task = await insertTask("user-a", { title: "Shipping", sheetUrl: SHEET_URL })
    await replaceTaskSheetMembers(task.id, [
      { memberId: memberA.id, sheetUser: "ana.videla" },
      { memberId: memberB.id, sheetUser: "beto.gomez" },
    ])
    await upsertDayStat(task.id, memberA.id, "2026-09-17", "done", 2)
    await upsertDayStat(task.id, memberB.id, "2026-09-17", "done", 3)

    const viewer = { id: "user-a", role: "supervisor" as const }
    const scoped = await getTaskSheetView(viewer, task.id, null, { desde: "2026-09-17", hasta: "2026-09-17" })
    assert.equal(scoped.members.length, 1)
    assert.equal(scoped.members[0].memberId, memberA.id)
    assert.equal(scoped.stats.get(memberB.id), undefined)

    const global = await getTaskSheetView(viewer, task.id, null, {
      desde: "2026-09-17",
      hasta: "2026-09-17",
      globalRoster: true,
    })
    assert.equal(global.members.length, 2)
    // Los stats siguen acotados al rango pedido, para ambos miembros.
    assert.equal(global.stats.get(memberA.id)?.get("2026-09-17")?.done, 2)
    assert.equal(global.stats.get(memberB.id)?.get("2026-09-17")?.done, 3)
  })
})
