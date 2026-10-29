/**
 * Puros de la unión por (día, iniciativa, usuario) (migración 106): fusión de
 * tramos en segundos ART, unión real con solape contado una vez, payload
 * `intervals_json` y parseo de vuelta para unión/solapado entre iniciativas.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
  foldDeliveryUserDayUnion,
  foldEffectiveUserDayUnion,
  foldSheetUserDayUnion,
  parseDayIntervals,
  rowNetIntervalsJson,
  rowNetSeconds,
  serializedUnionSeconds,
} from "@/lib/domain/user-day-time"

describe("user-day-time — unión por día/iniciativa/usuario (106)", () => {
  it("plataforma: fusiona tramos solapados en segundos ART y la unión cuenta el solape una vez", () => {
    const rows = foldDeliveryUserDayUnion([
      // t1: 12:00Z con 1 h → 11:00–12:00Z = 08:00–09:00 ART. t2: 11:30Z con 1 h → 07:30–08:30 ART.
      { art_date: "2026-08-10", schema_id: "s", rpc_username: "ana", task_id: "t1", rpc_full_name: null, submitted_at: "2026-08-10T12:00:00.000Z", duration_seconds: 3600, attempt_number: 1 },
      { art_date: "2026-08-10", schema_id: "s", rpc_username: "ana", task_id: "t2", rpc_full_name: null, submitted_at: "2026-08-10T11:30:00.000Z", duration_seconds: 3600, attempt_number: 1 },
    ])
    assert.equal(rows.length, 1)
    assert.equal(rows[0].unionSeconds, 5400, "unión 1 h 30, no la suma (2 h)")
    assert.equal(rows[0].intervalsJson, "[[27000,32400]]", "07:30–09:00 ART fusionado")
    assert.equal(rows[0].scopeId, "s")
    assert.equal(rows[0].userKey, "ana")
  })

  it("plataforma: descarta spans que cruzan medianoche y días sin tramos válidos", () => {
    const rows = foldDeliveryUserDayUnion([
      { art_date: "2026-08-10", schema_id: "s", rpc_username: "ana", task_id: "t1", rpc_full_name: null, submitted_at: "2026-08-10T03:30:00.000Z", duration_seconds: 7200, attempt_number: 1 },
    ])
    assert.deepEqual(rows, [], "único span cruza medianoche → sin fila")
  })

  it("planilla: fusiona tramos por (día, tarea, miembro) y usa elapsed cuando falta el end", () => {
    const rows = foldSheetUserDayUnion([
      { taskId: "t1", memberId: "m1", date: "2026-08-10", timestampStart: "2026-08-10 09:00:00", timestampEnd: "2026-08-10 10:00:00", elapsedSeconds: 3600 },
      { taskId: "t1", memberId: "m1", date: "2026-08-10", timestampStart: "2026-08-10 09:30:00", timestampEnd: null, elapsedSeconds: 1800 },
    ])
    assert.equal(rows.length, 1)
    assert.equal(rows[0].unionSeconds, 3600, "09:30–10:00 ya está cubierto")
    assert.equal(rows[0].intervalsJson, "[[32400,36000]]", "09:00–10:00 ART")
    assert.equal(rows[0].source, "sheet")
  })

  it("parseDayIntervals y serializedUnionSeconds hacen roundtrip del payload", () => {
    assert.deepEqual(parseDayIntervals("[[27000,32400]]"), [{ startMs: 27000000, endMs: 32400000 }])
    assert.equal(serializedUnionSeconds("[[0,60],[60,120]]"), 120)
    assert.deepEqual(parseDayIntervals("no-json"), [])
  })

  it("neto: el almuerzo 12:55–14:05 no cuenta (caso reportado 12:58→14:06)", () => {
    // 12:58 = 46680, 14:06 = 50760. Almuerzo con gracia: 46500–50700.
    const rows = foldSheetUserDayUnion([
      {
        taskId: "t1",
        memberId: "m1",
        date: "2026-09-29",
        timestampStart: "2026-09-29 12:58:00",
        timestampEnd: "2026-09-29 14:06:00",
        elapsedSeconds: null,
      },
    ])
    assert.equal(rows.length, 1)
    assert.equal(rows[0].unionSeconds, 4080, "68 min con la app abierta")
    assert.equal(rows[0].netSeconds, 60, "solo 14:05–14:06 sobrevive al almuerzo")
    assert.equal(rows[0].netIntervalsJson, "[[50700,50760]]")
  })

  it("neto: los breaks 11:00–11:15 y 16:00–16:15 se restan exactos", () => {
    const rows = foldSheetUserDayUnion([
      {
        taskId: "t1",
        memberId: "m1",
        date: "2026-09-29",
        timestampStart: "2026-09-29 10:50:00",
        timestampEnd: "2026-09-29 11:20:00",
        elapsedSeconds: null,
      },
    ])
    assert.equal(rows[0].unionSeconds, 1800, "30 min")
    assert.equal(rows[0].netSeconds, 900, "30 − 15 del break")
    assert.equal(rows[0].netIntervalsJson, "[[39000,39600],[40500,40800]]")
  })

  it("neto: un tramo fuera de las pausas queda igual", () => {
    const rows = foldSheetUserDayUnion([
      {
        taskId: "t1",
        memberId: "m1",
        date: "2026-09-29",
        timestampStart: "2026-09-29 09:00:00",
        timestampEnd: "2026-09-29 10:00:00",
        elapsedSeconds: null,
      },
    ])
    assert.equal(rows[0].unionSeconds, 3600)
    assert.equal(rows[0].netSeconds, 3600)
    assert.equal(rows[0].netIntervalsJson, rows[0].intervalsJson)
  })

  it("rowNetSeconds deriva de intervals_json cuando la fila es previa a la 114", () => {
    assert.equal(rowNetSeconds({ net_seconds: null, intervals_json: "[[46680,50760]]" }), 60)
    assert.equal(rowNetSeconds({ net_seconds: 120, intervals_json: "[[46680,50760]]" }), 120)
    assert.equal(rowNetIntervalsJson({ net_intervals_json: null, intervals_json: "[[46680,50760]]" }), "[[50700,50760]]")
  })
})

describe("user-day-time — tiempo efectivo entre iniciativas", () => {
  const raw = (schema: string, task: string, submitted: string, duration: number) => ({
    art_date: "2026-10-20",
    schema_id: schema,
    rpc_username: "ana",
    task_id: task,
    rpc_full_name: null,
    submitted_at: submitted,
    duration_seconds: duration,
    attempt_number: 1,
  })

  it("recorta el inicio al fin de la última entrega de la persona, en cualquier iniciativa", () => {
    // ART: B1 14:50–15:00, B2 15:25–15:30, A 14:50–15:50 (tarea abierta).
    const rows = foldEffectiveUserDayUnion([
      raw("a", "ta", "2026-10-20T18:50:00.000Z", 3600),
      raw("b", "tb1", "2026-10-20T18:00:00.000Z", 600),
      raw("b", "tb2", "2026-10-20T18:30:00.000Z", 300),
    ])
    const a = rows.find((row) => row.scopeId === "a")
    const b = rows.find((row) => row.scopeId === "b")
    assert.equal(
      a?.intervalsJson,
      "[[54000,55500],[55800,57000]]",
      "A conserva 15:00–15:25 y 15:30–15:50: el tiempo que ninguna otra entrega cubrió",
    )
    assert.equal(a?.netSeconds, 2700)
    assert.equal(b?.unionSeconds, 900, "B conserva sus dos tramos")
    const crudo = foldDeliveryUserDayUnion([
      raw("a", "ta", "2026-10-20T18:50:00.000Z", 3600),
      raw("b", "tb1", "2026-10-20T18:00:00.000Z", 600),
      raw("b", "tb2", "2026-10-20T18:30:00.000Z", 300),
    ])
    assert.equal(crudo.find((row) => row.scopeId === "a")?.unionSeconds, 3600, "el crudo no cambia")
  })

  it("una tarea anidada no borra el prefijo libre de la tarea que la contiene", () => {
    // B 14:30–14:50 cae dentro de A 14:00–15:00. A conserva 14:00–14:30 y 14:50–15:00.
    const rows = foldEffectiveUserDayUnion([
      raw("a", "ta", "2026-10-20T18:00:00.000Z", 3600),
      raw("b", "tb", "2026-10-20T17:50:00.000Z", 1200),
    ])
    const a = rows.find((row) => row.scopeId === "a")
    const b = rows.find((row) => row.scopeId === "b")
    assert.equal(a?.intervalsJson, "[[50400,52200],[53400,54000]]", "14:00–14:30 + 14:50–15:00")
    assert.equal(b?.unionSeconds, 1200)
    assert.equal(
      rows.reduce((sum, row) => sum + row.unionSeconds, 0),
      3600,
      "la suma es la unión real del día, no se pierde trabajo",
    )
  })

  it("fusiona en milisegundos: no deja huecos de 1 s entre entregas contiguas", () => {
    const rows = foldEffectiveUserDayUnion([
      raw("a", "t1", "2026-10-20T18:00:00.400Z", 600),
      raw("a", "t2", "2026-10-20T18:10:00.600Z", 600),
    ])
    assert.equal(rows[0].intervalsJson, "[[53400,54601]]", "un solo tramo 14:50:00–15:10:01")
    assert.equal(rows[0].unionSeconds, 1200, "el escalar sale de los ms: 1200,2 s")
  })

  it("neto efectivo: descuenta almuerzo y breaks igual que el crudo", () => {
    const rows = foldEffectiveUserDayUnion([raw("a", "t1", "2026-10-20T18:48:30.000Z", 13834)])
    assert.equal(rows[0].unionSeconds, 13834)
    assert.equal(rows[0].netSeconds, 9634, "13834 − 4200 de almuerzo")
    assert.equal(rows[0].netIntervalsJson, "[[43076,46500],[50700,56910]]")
  })

  it("no colapsa la misma tarea repetida en otro día (dedupe por día, no global)", () => {
    const acrossDays = foldEffectiveUserDayUnion([
      { art_date: "2026-10-20", schema_id: "a", rpc_username: "ana", task_id: "t1", rpc_full_name: null, submitted_at: "2026-10-20T18:00:00.000Z", duration_seconds: 600, attempt_number: 2 },
      { art_date: "2026-10-21", schema_id: "a", rpc_username: "ana", task_id: "t1", rpc_full_name: null, submitted_at: "2026-10-21T18:00:00.000Z", duration_seconds: 600, attempt_number: 1 },
    ])
    assert.deepEqual(
      acrossDays.map((row) => row.artDate).sort(),
      ["2026-10-20", "2026-10-21"],
      "ambos días conservan su entrega",
    )
    assert.equal(acrossDays[0].unionSeconds, 600)
    assert.equal(acrossDays[1].unionSeconds, 600)
  })

  it("invariante: la suma entre iniciativas no supera la unión real del día", () => {    const input = [
      raw("a", "ta", "2026-10-20T19:00:00.000Z", 3600), // A 15:00–16:00
      raw("b", "tb", "2026-10-20T18:30:00.000Z", 600), // B 15:20–15:30
    ]
    const effective = foldEffectiveUserDayUnion(input)
    const crudo = foldDeliveryUserDayUnion(input)
    const effTotal = effective.reduce((sum, row) => sum + row.netSeconds, 0)
    const rawTotal = crudo.reduce((sum, row) => sum + row.unionSeconds, 0)
    assert.equal(effTotal, 3600, "15:00–15:20 + 15:20–15:30 + 15:30–16:00")
    assert.ok(effTotal < rawTotal, "el solape se descuenta")
    assert.ok(
      effective.every((row) => row.unionSeconds <= 3600),
      "ninguna iniciativa efectiva puede superar el tramo crudo más largo",
    )
  })
})
