/**
 * Planilla timeline ↔ reuniones de Calendar (fix 2026-10-05).
 *
 * Bug: en /seguimiento el reporte agregado de PLANILLA pintaba como bache un
 * hueco cubierto por una reunión de Calendar, mientras el modal de justificación,
 * las stats de planilla y /members/baches ya la excluían (el modal no listaba el
 * bache → no se podía justificar). Causa: `buildUnifiedDayTimeline` no recibía
 * `busy` (solo lo hacía `buildDayTimeline` de plataforma).
 *
 * Invariante que se fija acá:
 * - CON `busy`: el hueco cubierto deja de ser bache y la reunión viaja en
 *   `meetingWindows` (para el render gris).
 * - SIN `busy`: la timeline es idéntica a la de siempre.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import { MemberTimeline } from "@/components/feature/seguimiento/member-timeline"
import { buildSheetRangeReport } from "@/lib/domain/sheet-range-report"
import {
  artDateMidnightMs,
  buildUnifiedDayTimeline,
  type DayTimeline,
} from "@/lib/domain/seguimiento"

const DAY = "2026-10-05"

function at(h: number, m: number, s = 0): string {
  return `${DAY} ${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
}

// Dos filas CORTAS (net ≤ M = 300 s → sin remanente intra) dejan el hueco
// 10:43:27 → 11:05:15 (bruto 1308 s; el break 11:00–11:15 lo deja en 993 s
// ≥ 10 min → bache). La reunión (ms UTC) 10:43:27 → 11:00 lo cubre ENTERO.
const WINDOWS = [
  { start: at(10, 39, 0), end: at(10, 43, 27) },
  { start: at(11, 5, 15), end: at(11, 9, 0) },
]

const MIDNIGHT = artDateMidnightMs(DAY)
assert.ok(MIDNIGHT !== null, "artDateMidnightMs(DAY) debe resolver")
const MEETING = [
  { fromMs: MIDNIGHT + (10 * 3600 + 43 * 60 + 27) * 1000, toMs: MIDNIGHT + 11 * 3600 * 1000 },
]

function unified(busy?: typeof MEETING): DayTimeline {
  return buildUnifiedDayTimeline(
    { sheetTasks: [{ taskId: "M6", taskTitle: "M6", windows: WINDOWS, maxToleranceSeconds: 300 }] },
    { date: DAY, ...(busy ? { busy } : null) },
  )
}

function bigGaps(t: DayTimeline) {
  return t.gaps.filter((g) => g.seconds >= 600)
}

describe("buildUnifiedDayTimeline: reuniones de Calendar (planilla)", () => {
  it("sin busy el hueco es bache (comportamiento actual intacto)", () => {
    const t = unified()
    const big = bigGaps(t)
    assert.equal(big.length, 1, "un bache ≥10 min")
    assert.equal(big[0]!.seconds, 993, "10:43:27→11:00 tras el break")
    assert.equal(t.meetingWindows?.length ?? 0, 0, "sin reuniones no hay ventanas")
  })

  it("con busy el bache desaparece y la reunión viaja para el render", () => {
    const t = unified(MEETING)
    assert.equal(bigGaps(t).length, 0, "el hueco ya no es bache")
    assert.equal(t.meetingWindows?.length, 1, "la reunión se expone")
    assert.equal(t.meetingWindows?.[0]!.seconds, 993)
  })
})

describe("buildSheetRangeReport: cablea busyByMemberDate en la timeline", () => {
  function source(busy?: typeof MEETING) {
    return buildSheetRangeReport({
      taskId: "M6",
      taskTitle: "M6",
      maxToleranceSeconds: 300,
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
      ...(busy ? { busyByMemberDate: new Map([[`m1|${DAY}`, busy]]) } : null),
    })
  }

  it("sin busy: la timeline del reporte muestra el bache", () => {
    const timeline = source().days[0]!.timelines["m1"]!
    assert.equal(bigGaps(timeline).length, 1)
  })

  it("con busy: la timeline del reporte lo excluye (paridad con el modal)", () => {
    const timeline = source(MEETING).days[0]!.timelines["m1"]!
    assert.equal(bigGaps(timeline).length, 0)
    assert.equal(timeline.meetingWindows?.length, 1)
  })
})

describe("MemberTimeline: render de la reunión", () => {
  it("pinta la ventana de reunión con su leyenda", () => {
    const html = renderToStaticMarkup(
      createElement(MemberTimeline, { timeline: unified(MEETING), artDate: DAY, toleranceSeconds: 300 }),
    )
    assert.match(html, /En reunión \(Calendar\)/, "tooltip/aria de la ventana")
    assert.match(html, /Reunión \(Calendar\)/, "entrada de leyenda")
  })

  it("sin meetingWindows no inventa la leyenda", () => {
    const html = renderToStaticMarkup(
      createElement(MemberTimeline, { timeline: unified(), artDate: DAY, toleranceSeconds: 300 }),
    )
    assert.doesNotMatch(html, /Reunión \(Calendar\)/)
  })
})

describe("wiring del service (source assertion)", () => {
  it("getSheetRangeReport carga y cablea las reuniones a la timeline", () => {
    const src = readFileSync(join(process.cwd(), "lib/services/sheet-range-report.ts"), "utf8")
    assert.match(src, /buildBusyIndex\(rows\)/, "resuelve member→person y trae las reuniones")
    assert.match(src, /busyByMemberDate/, "las pasa al source")
    assert.match(src, /artDateMidnightMs/, "convierte segundos ART → ms UTC")
  })
})
