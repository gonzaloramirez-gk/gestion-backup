/**
 * Puros de la unión por (día, iniciativa, usuario) (migración 106): fusión de
 * tramos en segundos ART, unión real con solape contado una vez, payload
 * `intervals_json` y parseo de vuelta para unión/solapado entre iniciativas.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
  foldDeliveryUserDayUnion,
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
