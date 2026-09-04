/**
 * Seguimiento — cambios inteligentes de iniciativa (lib/domain/seguimiento.ts).
 *
 * detectInitiativeSwitches sobre intervalos ordenados por startMs numérico +
 * buildDayTimeline (switches + flag coveredBySwitch sin tocar totales).
 * Sin DB.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"

import {
  aggregateMemberDeliveries,
  buildDayTimeline,
  dedupeDeliveries,
  detectInitiativeSwitches,
} from "@/lib/domain/seguimiento"

function row(
  taskId: string,
  endIso: string,
  durationSeconds: number,
  schemaId: string | null,
  name: string | null = null,
) {
  return {
    task_id: taskId,
    submitted_at: endIso,
    duration_seconds: durationSeconds,
    attempt_number: 1,
    schema_id: schemaId,
    initiative_name: name,
  }
}

const A = "schema-a"
const B = "schema-b"

describe("detectInitiativeSwitches — A→B→A cierra el retorno", () => {
  it("dos switches; el primero con returnedAtIso al reaparecer A", () => {
    const switches = detectInitiativeSwitches([
      { startMs: Date.parse("2026-10-09T09:55:00.000Z"), endMs: Date.parse("2026-10-09T10:00:00.000Z"), schemaId: A, initiativeName: "Alpha" },
      { startMs: Date.parse("2026-10-09T10:55:00.000Z"), endMs: Date.parse("2026-10-09T11:00:00.000Z"), schemaId: B, initiativeName: "Beta" },
      { startMs: Date.parse("2026-10-09T11:55:00.000Z"), endMs: Date.parse("2026-10-09T12:00:00.000Z"), schemaId: A, initiativeName: "Alpha" },
    ])
    assert.equal(switches.length, 2)
    assert.deepEqual(
      { ...switches[0], coveringSeconds: 0, micro: false },
      {
        fromSchema: A,
        toSchema: B,
        fromName: "Alpha",
        toName: "Beta",
        atIso: "2026-10-09T10:55:00.000Z",
        returnedAtIso: "2026-10-09T11:55:00.000Z",
        coveringSeconds: 0,
        micro: false,
      },
    )
    assert.equal(switches[0].coveringSeconds, 55 * 60)
    assert.equal(switches[0].micro, false)
    assert.equal(switches[1].fromSchema, B)
    assert.equal(switches[1].toSchema, A)
    assert.equal(switches[1].atIso, "2026-10-09T11:55:00.000Z")
    assert.equal(switches[1].returnedAtIso, null)
  })
})

describe("detectInitiativeSwitches — B sin retorno queda abierto", () => {
  it("un switch con returnedAtIso null", () => {
    const switches = detectInitiativeSwitches([
      { startMs: Date.parse("2026-10-09T09:55:00.000Z"), endMs: Date.parse("2026-10-09T10:00:00.000Z"), schemaId: A },
      { startMs: Date.parse("2026-10-09T10:55:00.000Z"), endMs: Date.parse("2026-10-09T11:00:00.000Z"), schemaId: B },
    ])
    assert.equal(switches.length, 1)
    assert.equal(switches[0].fromSchema, A)
    assert.equal(switches[0].toSchema, B)
    assert.equal(switches[0].returnedAtIso, null)
    assert.equal(switches[0].coveringSeconds, 55 * 60)
  })
})

describe("detectInitiativeSwitches — micro-switch se reporta igual", () => {
  it("hueco < 120 s: flagged micro pero presente", () => {
    const switches = detectInitiativeSwitches([
      { startMs: Date.parse("2026-10-09T09:55:00.000Z"), endMs: Date.parse("2026-10-09T10:00:00.000Z"), schemaId: A },
      { startMs: Date.parse("2026-10-09T10:01:00.000Z"), endMs: Date.parse("2026-10-09T10:02:00.000Z"), schemaId: B },
    ])
    assert.equal(switches.length, 1)
    assert.equal(switches[0].micro, true)
    assert.equal(switches[0].coveringSeconds, 60)
  })
})

describe("detectInitiativeSwitches — bordes que no emiten", () => {
  it("misma iniciativa seguida → sin switches", () => {
    const switches = detectInitiativeSwitches([
      { startMs: 1000, endMs: 2000, schemaId: A },
      { startMs: 3000, endMs: 4000, schemaId: A },
    ])
    assert.deepEqual(switches, [])
  })

  it("solape entre iniciativas (sin hueco) → sin switch", () => {
    const switches = detectInitiativeSwitches([
      { startMs: 1000, endMs: 5000, schemaId: A },
      { startMs: 3000, endMs: 6000, schemaId: B },
    ])
    assert.deepEqual(switches, [])
  })

  it("filas sin schema (unlinked) nunca emiten switches", () => {
    const switches = detectInitiativeSwitches([
      { startMs: 1000, endMs: 2000, schemaId: null },
      { startMs: 3000, endMs: 4000, schemaId: A },
      { startMs: 5000, endMs: 6000, schemaId: null },
    ])
    assert.deepEqual(switches, [])
  })

  it("vacío → vacío", () => {
    assert.deepEqual(detectInitiativeSwitches([]), [])
  })
})

describe("dedupeDeliveries — mismo task_id en 2 schemas no colapsa", () => {
  it("clave (schema_id, task_id): dos ganadores y dos tareas", () => {
    const rows = [
      row("t1", "2026-10-09T10:00:00.000Z", 300, A, "Alpha"),
      row("t1", "2026-10-09T11:00:00.000Z", 300, B, "Beta"),
    ]
    assert.equal(dedupeDeliveries(rows).length, 2)
    const stats = aggregateMemberDeliveries(rows)
    assert.equal(stats.tareas, 2)
    const timeline = buildDayTimeline(rows)
    assert.equal(timeline.intervals.length, 2)
    assert.equal(timeline.intervals[0].schemaId, A)
    assert.equal(timeline.intervals[1].schemaId, B)
    assert.equal(timeline.switches.length, 1)
    assert.equal(timeline.switches[0].fromSchema, A)
    assert.equal(timeline.switches[0].toSchema, B)
  })

  it("mismo task_id y mismo schema sí deduplica (mayor attempt gana)", () => {
    const rows = [
      { ...row("t1", "2026-10-09T10:00:00.000Z", 300, A), attempt_number: 1 },
      { ...row("t1", "2026-10-09T10:05:00.000Z", 120, A), attempt_number: 2 },
    ]
    assert.equal(dedupeDeliveries(rows).length, 1)
  })
})

describe("buildDayTimeline — switches y coveredBySwitch sin tocar totales", () => {
  it("A→B→A: gaps flagged covered, totales idénticos a la suma", () => {
    const timeline = buildDayTimeline([
      row("t1", "2026-10-09T10:00:00.000Z", 300, A, "Alpha"),
      row("t2", "2026-10-09T11:00:00.000Z", 300, B, "Beta"),
      row("t3", "2026-10-09T12:00:00.000Z", 300, A, "Alpha"),
    ])
    assert.equal(timeline.switches.length, 2)
    assert.equal(timeline.switches[0].returnedAtIso, "2026-10-09T11:55:00.000Z")
    assert.equal(timeline.gaps.length, 2)
    assert.ok(timeline.gaps.every((gap) => gap.coveredBySwitch))
    // Totales intactos: 900 s trabajo + 6600 s baches.
    assert.equal(timeline.totals.workSeconds, 900)
    assert.equal(timeline.totals.gapSeconds, 6600)
  })

  it("misma iniciativa: gaps NO cubiertos por switch", () => {
    const timeline = buildDayTimeline([
      row("t1", "2026-10-09T10:00:00.000Z", 60, A),
      row("t2", "2026-10-09T10:20:00.000Z", 60, A),
    ])
    assert.deepEqual(timeline.switches, [])
    assert.equal(timeline.gaps.length, 1)
    assert.equal(timeline.gaps[0].coveredBySwitch, false)
    assert.equal(timeline.totals.gapSeconds, 19 * 60)
  })

  it("switch sobre el almuerzo: se detecta, el almuerzo no suma, piezas flagged", () => {
    const timeline = buildDayTimeline([
      // t1 [12:49–12:50 ART] = [15:49–15:50 UTC], iniciativa A
      row("t1", "2026-10-09T15:50:00.000Z", 60, A, "Alpha"),
      // t2 [14:10–14:11 ART] = [17:10–17:11 UTC], iniciativa B
      row("t2", "2026-10-09T17:11:00.000Z", 60, B, "Beta"),
    ])
    assert.equal(timeline.switches.length, 1)
    assert.equal(timeline.switches[0].atIso, "2026-10-09T17:10:00.000Z")
    assert.equal(timeline.switches[0].coveringSeconds, 80 * 60)
    // Lunch split intacto: 2 piezas efectivas flagged + ventana aparte.
    assert.equal(timeline.gaps.length, 2)
    assert.ok(timeline.gaps.every((gap) => gap.coveredBySwitch))
    assert.equal(timeline.lunchWindows.length, 1)
    assert.equal(timeline.totals.gapSeconds, 600)
  })

  it("filas legacy sin schema: intervalos con null y sin switches", () => {
    const timeline = buildDayTimeline([
      { task_id: "t1", submitted_at: "2026-10-09T10:00:00.000Z", duration_seconds: 300, attempt_number: 1 },
      { task_id: "t2", submitted_at: "2026-10-09T11:00:00.000Z", duration_seconds: 300, attempt_number: 1 },
    ])
    assert.deepEqual(timeline.switches, [])
    assert.equal(timeline.intervals[0].schemaId, null)
    assert.equal(timeline.gaps[0].coveredBySwitch, false)
  })
})
