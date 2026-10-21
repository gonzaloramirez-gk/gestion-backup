/**
 * Planilla timeline ↔ cambios de iniciativa (fix 2026-10-05, misma clase que el
 * fix de reuniones).
 *
 * Bug: en /seguimiento (planilla) un hueco cubierto por trabajo en OTRA
 * iniciativa aparecía como switch en el modal pero la timeline lo contaba como
 * bache. Causa: `buildSheetRangeReport` arma la timeline solo con las ventanas
 * de la tarea vista; `buildUnifiedDayTimeline` no recibía la cobertura cross-task
 * (`externalWork`), que la plataforma sí usa (`coveredByInitiative`).
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { timelinePauseReconcile } from "@/components/feature/seguimiento/member-timeline"
import { buildSheetRangeReport } from "@/lib/domain/sheet-range-report"
import {
  artDateMidnightMs,
  buildUnifiedDayTimeline,
  type DayTimeline,
  type ExternalWorkInterval,
} from "@/lib/domain/seguimiento"

const DAY = "2026-10-05"

function at(h: number, m: number, s = 0): string {
  return `${DAY} ${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
}

const MIDNIGHT = artDateMidnightMs(DAY)
assert.ok(MIDNIGHT !== null, "artDateMidnightMs(DAY) debe resolver")

// Dos filas cortas dejan el hueco 10:00 → 10:30 (1800 s, sin lunch/break). La
// persona trabajó en "Search KMI MLC" 10:05 → 10:25 (estrictamente adentro).
const WINDOWS = [
  { start: at(9, 30, 0), end: at(10, 0, 0) },
  { start: at(10, 30, 0), end: at(11, 0, 0) },
]
const M = 100000 // sin remanente intra (aísla el hueco inter)
const COVER: ExternalWorkInterval[] = [
  { startMs: MIDNIGHT + (10 * 3600 + 5 * 60) * 1000, endMs: MIDNIGHT + (10 * 3600 + 25 * 60) * 1000, initiativeName: "Search KMI MLC" },
]

function unified(externalWork?: ExternalWorkInterval[]): DayTimeline {
  return buildUnifiedDayTimeline(
    { sheetTasks: [{ taskId: "M6", taskTitle: "M6", windows: WINDOWS, maxToleranceSeconds: M }] },
    { date: DAY, ...(externalWork ? { externalWork } : null) },
  )
}

function bigGap(t: DayTimeline) {
  return t.gaps.find((g) => g.seconds >= 600)
}

function coveredGap(t: DayTimeline) {
  return t.gaps.find((g) => (g.coveredByInitiative?.length ?? 0) > 0)
}

describe("buildUnifiedDayTimeline: cobertura cross-task (externalWork)", () => {
  it("sin externalWork el hueco NO está cubierto", () => {
    const gap = bigGap(unified())
    assert.ok(gap, "hay un hueco ≥10 min")
    assert.equal(gap.coveredByInitiative, undefined)
  })

  it("con externalWork el tramo real viaja cubierto y el remanente es bache", () => {
    const t = unified(COVER)
    const covered = coveredGap(t)
    assert.ok(covered)
    assert.deepEqual(covered.coveredByInitiative, ["Search KMI MLC"])
    assert.equal(covered.seconds, 20 * 60, "10:05→10:25")
    // Prorrateo: quedan 10′ no cubiertos (10:00→10:05 + 10:25→10:30) → bache.
    assert.equal(timelinePauseReconcile(t, M).counted.bacheCount, 1)
  })
})

describe("buildSheetRangeReport: cablea coverageByMemberDate en la timeline", () => {
  function source(withCover: boolean) {
    return buildSheetRangeReport({
      taskId: "M6",
      taskTitle: "M6",
      maxToleranceSeconds: M,
      members: [{ memberId: "m1", memberName: "Emanuel Sanchez" }],
      doneByMemberDate: new Map([["m1", new Map([[DAY, 2]])]]),
      elapsedByMemberDate: new Map(),
      ultimaByMemberDate: new Map(),
      windowsByMemberDate: new Map([["m1", new Map([[DAY, WINDOWS]])]]),
      bachesByMemberDate: new Map(),
      excessByMemberDate: new Map(),
      windowJustified: new Map(),
      excessJustified: new Map(),
      holidays: new Map(),
      desde: DAY,
      hasta: DAY,
      ...(withCover ? { coverageByMemberDate: new Map([[`m1|${DAY}`, COVER]]) } : null),
    })
  }

  it("sin cobertura: el reporte de planilla muestra el bache", () => {
    const t = source(false).days[0]!.timelines["m1"]!
    assert.equal(bigGap(t)!.coveredByInitiative, undefined)
    assert.equal(timelinePauseReconcile(t, M).counted.bacheCount, 1)
  })

  it("con cobertura: la timeline excluye el tramo cubierto y deja el remanente", () => {
    const t = source(true).days[0]!.timelines["m1"]!
    const covered = coveredGap(t)
    assert.ok(covered)
    assert.deepEqual(covered.coveredByInitiative, ["Search KMI MLC"])
    assert.equal(covered.seconds, 20 * 60)
    assert.equal(timelinePauseReconcile(t, M).counted.bacheCount, 1)
  })
})

describe("buildUnifiedDayTimeline: cobertura del remanente intra (externalWork)", () => {
  // Una fila larga (50′ = 3000 s) con M = 300 deja remanente intra de 2700 s.
  const LONG = [{ start: at(9, 30, 0), end: at(10, 20, 0) }]
  const INTRA_M = 300
  const COVER_ROW: ExternalWorkInterval[] = [
    {
      startMs: MIDNIGHT + (9 * 3600 + 35 * 60) * 1000,
      endMs: MIDNIGHT + (10 * 3600 + 15 * 60) * 1000,
      initiativeName: "Search KMI MLC",
    },
  ]

  function intraTimeline(withCover: boolean): DayTimeline {
    return buildUnifiedDayTimeline(
      { sheetTasks: [{ taskId: "M6", taskTitle: "M6", windows: LONG, maxToleranceSeconds: INTRA_M }] },
      { date: DAY, ...(withCover ? { externalWork: COVER_ROW } : null) },
    )
  }

  function intraGap(t: DayTimeline) {
    return t.gaps.find((g) => g.kind === "self" && g.seconds >= 600)
  }

  it("sin cobertura el remanente intra cuenta como bache", () => {
    const day = intraTimeline(false)
    const gap = intraGap(day)
    assert.ok(gap, "hay remanente intra ≥10 min")
    assert.equal(gap.coveredByInitiative, undefined)
    assert.equal(timelinePauseReconcile(day, INTRA_M).counted.bacheCount, 1)
  })

  it("con cobertura el remanente intra viaja cubierto (no bache)", () => {
    const day = intraTimeline(true)
    const gap = intraGap(day)
    assert.ok(gap)
    assert.deepEqual(gap.coveredByInitiative, ["Search KMI MLC"])
    assert.equal(timelinePauseReconcile(day, INTRA_M).counted.bacheCount, 0)
  })
})
