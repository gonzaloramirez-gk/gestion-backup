/**
 * Exclusión total de baches con reunión (tick 20min 2026-09-16).
 *
 * - Sheets (`effectiveGapSeconds`): reunión total/parcial resta del neto;
 *   reunión 100 % dentro del almuerzo NO descuenta dos veces (lunch primero).
 * - Plataforma (`buildNetGaps` con `busy`): espejo de sheets — lunch primero
 *   en el splitter, meeting después por pieza post-lunch, clamp ≥0; pieza
 *   100 % cubierta sale de raw/counted/gapSeconds.
 * - Orden lunch → meeting → flex: el flex corre sobre sobrevivientes (gap
 *   100 % reunión nunca consume permitido).
 * - Guard del tick 20min (`isMeetingRefreshDue`, puro).
 *
 * Patrón node:test + tsx, 100 % puro (sin BD).
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { applyFlexBreaks } from "@/lib/domain/baches"
import { buildNetGaps } from "@/lib/domain/seguimiento"
import { isMeetingRefreshDue } from "@/lib/services/google-meetings"
import { effectiveGapSeconds } from "@/lib/services/task-sheets"

const DAY = "2026-10-09"

/** Wall ART "HH:MM:SS" en la fecha del test. */
const stamp = (hour: number, minute: number, second = 0): string =>
  `${DAY} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}`

/** Segundos ART desde medianoche. */
const sec = (hour: number, minute: number, second = 0): number => hour * 3600 + minute * 60 + second

/** Hora ART → ms UTC (ART = UTC−3 fijo, sin DST). */
function artMs(hour: number, minute: number, second = 0): number {
  return Date.UTC(2026, 9, 9, hour + 3, minute, second)
}

/** Intervalo Supabase de 60 s que TERMINA en (hour, minute) ART. */
function taskEndingAt(hour: number, minute: number) {
  const endMs = artMs(hour, minute)
  return { startMs: endMs - 60 * 1000, endMs }
}

describe("sheets effectiveGapSeconds con reuniones", () => {
  it("reunión total (10:00–11:00 cubre todo el gap) → 0, no es bache", () => {
    const busy = [{ startSec: sec(10, 0), endSec: sec(11, 0) }]
    assert.equal(effectiveGapSeconds(stamp(10, 0), stamp(11, 0), busy), 0)
  })

  it("reunión parcial (10:20–10:40 en gap 10:00–11:00) → 40 min netos", () => {
    const busy = [{ startSec: sec(10, 20), endSec: sec(10, 40) }]
    assert.equal(effectiveGapSeconds(stamp(10, 0), stamp(11, 0), busy), 40 * 60)
  })
})

describe("plataforma buildNetGaps con busy", () => {
  it("gap 10:00–11:00 con reunión total → sin baches (fuera de counted/total)", () => {
    const intervals = [taskEndingAt(10, 0), { startMs: artMs(11, 0), endMs: artMs(11, 0) + 60 * 1000 }]
    const busy = [{ fromMs: artMs(10, 0), toMs: artMs(11, 0) }]
    const net = buildNetGaps(intervals, { thresholdSeconds: 600, busy })
    assert.equal(net.counted.length, 0)
    assert.equal(net.totalSeconds, 0)
  })

  it("gap 10:00–11:00 con reunión parcial 10:20–10:40 → 40 min netos", () => {
    const intervals = [taskEndingAt(10, 0), { startMs: artMs(11, 0), endMs: artMs(11, 0) + 60 * 1000 }]
    const busy = [{ fromMs: artMs(10, 20), toMs: artMs(10, 40) }]
    const net = buildNetGaps(intervals, { thresholdSeconds: 600, busy })
    assert.equal(net.counted.length, 1)
    assert.equal(net.totalSeconds, 40 * 60)
  })
})

describe("lunch∩meeting sin doble-resta (lunch primero)", () => {
  it("sheets: gap 12:00–14:10 con reunión 13:00–13:30 (dentro del almuerzo) → 60 min (no 30)", () => {
    // Wall 130 − lunch 70 = base 60; la reunión vive dentro del almuerzo ya
    // excluido, así que el neto queda en 60 (12:00–12:55 = 55 + 14:05–14:10 = 5).
    const busy = [{ startSec: sec(13, 0), endSec: sec(13, 30) }]
    assert.equal(effectiveGapSeconds(stamp(12, 0), stamp(14, 10), busy), 60 * 60)
  })

  it("plataforma: gap 12:00–14:30 con reunión 13:00–13:30 (dentro del almuerzo) → 80 min intactos", () => {
    // Piezas post-lunch: 12:00–12:55 (55) + 14:05–14:30 (25) = 80; la reunión
    // no pisa ninguna pieza (vive en el almuerzo excluido).
    const intervals = [taskEndingAt(12, 0), { startMs: artMs(14, 30), endMs: artMs(14, 30) + 60 * 1000 }]
    const busy = [{ fromMs: artMs(13, 0), toMs: artMs(13, 30) }]
    const net = buildNetGaps(intervals, { thresholdSeconds: 600, busy })
    assert.equal(net.totalSeconds, 80 * 60)
  })
})

describe("flex+meeting (lunch → meeting → flex)", () => {
  it("gap 11:00–12:00 con reunión 11:00–11:30 → neto 30 min y flex otorga 15 (no sobre lo cubierto)", () => {
    const intervals = [taskEndingAt(11, 0), { startMs: artMs(12, 0), endMs: artMs(12, 0) + 60 * 1000 }]
    const busy = [{ fromMs: artMs(11, 0), toMs: artMs(11, 30) }]
    const net = buildNetGaps(intervals, { thresholdSeconds: 600, busy })
    assert.equal(net.totalSeconds, 30 * 60)
    // El flex corre sobre el sobreviviente (30 min en ventana 11–13): otorga 15.
    const items = net.counted.map((g) => ({
      date: DAY,
      from: "11:00",
      to: "12:00",
      seconds: g.seconds,
      autoBreak: false as boolean,
      autoBreakSeconds: undefined as number | undefined,
    }))
    applyFlexBreaks(items)
    assert.equal(items[0]?.autoBreak, true)
    assert.equal(items[0]?.autoBreakSeconds, 15 * 60)
  })

  it("gap 100 % en reunión no llega al flex (sale del conteo antes)", () => {
    const intervals = [taskEndingAt(11, 0), { startMs: artMs(11, 30), endMs: artMs(11, 30) + 60 * 1000 }]
    const busy = [{ fromMs: artMs(11, 0), toMs: artMs(11, 30) }]
    const net = buildNetGaps(intervals, { thresholdSeconds: 600, busy })
    assert.equal(net.counted.length, 0)
    assert.equal(net.totalSeconds, 0)
  })
})

describe("guard del tick 20min (puro)", () => {
  it("primer tick (sin marca) siempre toca; <20min no; ≥20min sí", () => {
    const now = Date.UTC(2026, 9, 9, 15, 0, 0)
    const min20 = 20 * 60 * 1000
    assert.equal(isMeetingRefreshDue(0, now, min20), true)
    assert.equal(isMeetingRefreshDue(now - 19 * 60 * 1000, now, min20), false)
    assert.equal(isMeetingRefreshDue(now - 20 * 60 * 1000, now, min20), true)
    assert.equal(isMeetingRefreshDue(now - 61 * 60 * 1000, now, min20), true)
  })
})
