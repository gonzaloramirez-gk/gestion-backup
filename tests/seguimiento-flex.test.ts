/**
 * Seguimiento — cards netas de break flexible (2026-09-16).
 *
 * Las 5 cards debajo del timeline en /seguimiento respetan la lógica canónica
 * vigente (fuente única `applyFlexBreaks`, vía `timelineFlexAutoBreak`):
 * - Focos (stats.baches neto para ranking/flags).
 * - Trabajo vs baches (gapSeconds neto, work intacto).
 * - Distribución (por gap neto, 100 % a break fuera, micros intactos).
 * - Minutos en tarea (workSeconds, una sola definición de trabajo).
 * - Tareas por miembro (conteo, sin tocar).
 *
 * Patrón node:test puro (sin BD), como tests/baches-flex-break.test.ts:
 * `buildDayTimeline` + `aggregateMemberDeliveries` + `timelineFlexAutoBreak`.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { FLEX_BREAK_ALLOWANCE_SEC } from "@/lib/domain/baches"
import {
  aggregateMemberDeliveries,
  buildDayTimeline,
  timelineFlexAutoBreak,
  type DayTimelineGap,
} from "@/lib/domain/seguimiento"

const DATE = "2026-09-14"

/** Hora ART wall → ms UTC (ART = UTC−3 fijo, sin DST). */
function artMs(hour: number, minute: number): number {
  return Date.UTC(2026, 8, 14, hour + 3, minute, 0)
}

function artIso(hour: number, minute: number): string {
  return new Date(artMs(hour, minute)).toISOString()
}

/**
 * Dos tareas cortas (60 s, sin self) que materializan EXACTAMENTE el gap
 * [from → to] ART: t1 termina en `from`, t2 empieza en `to`.
 */
function gapRows(fromH: number, fromM: number, toH: number, toM: number) {
  const fromEnd = artMs(fromH, fromM)
  const toStart = artMs(toH, toM)
  return [
    { task_id: "t1", submitted_at: new Date(fromEnd).toISOString(), duration_seconds: 60, attempt_number: 1 },
    { task_id: "t2", submitted_at: new Date(toStart + 60_000).toISOString(), duration_seconds: 60, attempt_number: 1 },
  ]
}

/** Neto por gap (misma fórmula que la vista): max(0, seconds − auto), cubiertos fuera. */
function netGaps(gaps: DayTimelineGap[], auto: number[]): number[] {
  return gaps.map((gap, i) => {
    if ((gap.coveredByInitiative?.length ?? 0) > 0) return 0
    return Math.max(0, gap.seconds - (auto[i] ?? 0))
  })
}

describe("seguimiento flex — 11:30→12:00 = 15 break + 15 bache en stacked/donut/focos", () => {
  it("focos/stacked/donut netean 15 y dejan 15", () => {
    const rows = gapRows(11, 30, 12, 0)
    const stats = aggregateMemberDeliveries(rows)
    assert.equal(stats.baches, 30 * 60)

    const tl = buildDayTimeline(rows)
    assert.equal(tl.gaps.length, 1)
    assert.equal(tl.gaps[0].seconds, 30 * 60)
    assert.equal(tl.totals.gapSeconds, 30 * 60)

    const auto = timelineFlexAutoBreak(tl.gaps, DATE)
    assert.equal(auto.length, 1)
    assert.equal(auto[0], FLEX_BREAK_ALLOWANCE_SEC)

    // Focos: stats neto (igual que overview neto).
    const focosNet = Math.max(0, stats.baches - auto.reduce((s, a) => s + a, 0))
    assert.equal(focosNet, 15 * 60)

    // Stacked: suma de nets por gap.
    const nets = netGaps(tl.gaps, auto)
    assert.deepEqual(nets, [15 * 60])
    assert.equal(Math.round(nets.reduce((s, n) => s + n, 0) / 60), 15)

    // Donut: el neto sigue en "descanso" (15 min ≤ 30).
    assert.equal(tl.gaps[0].severity, "descanso")
    assert.ok(nets[0] > 0)
  })
})

describe("seguimiento flex — 11:02→11:12 (10 min) va entero a break y sale de totales", () => {
  it("focos/stacked/donut quedan en 0 y el gap se excluye", () => {
    const rows = gapRows(11, 2, 11, 12)
    const stats = aggregateMemberDeliveries(rows)
    assert.equal(stats.baches, 10 * 60)

    const tl = buildDayTimeline(rows)
    assert.equal(tl.gaps.length, 1)
    assert.equal(tl.gaps[0].seconds, 10 * 60)

    const auto = timelineFlexAutoBreak(tl.gaps, DATE)
    assert.equal(auto[0], 10 * 60)

    const focosNet = Math.max(0, stats.baches - (auto[0] ?? 0))
    assert.equal(focosNet, 0)

    const nets = netGaps(tl.gaps, auto)
    assert.deepEqual(nets, [0])

    // Donut: neto 0 → fuera (no pinta segmento).
    const visible = nets.filter((n) => n > 0)
    assert.deepEqual(visible, [])
  })
})

describe("seguimiento flex — fuera de ventana intacto", () => {
  it("14:30→15:00 (30 min, sin flex ni almuerzo) queda entero", () => {
    const rows = gapRows(14, 30, 15, 0)
    const stats = aggregateMemberDeliveries(rows)
    assert.equal(stats.baches, 30 * 60)

    const tl = buildDayTimeline(rows)
    assert.equal(tl.gaps.length, 1)
    assert.equal(tl.gaps[0].seconds, 30 * 60)

    const auto = timelineFlexAutoBreak(tl.gaps, DATE)
    assert.equal(auto[0], 0)

    const focosNet = Math.max(0, stats.baches - (auto[0] ?? 0))
    assert.equal(focosNet, 30 * 60)

    const nets = netGaps(tl.gaps, auto)
    assert.deepEqual(nets, [30 * 60])
  })
})

describe("seguimiento flex — minutos en tarea usa workSeconds (una sola definición)", () => {
  it("self-bache no es trabajo verde: workChart 0 vs promedio×tareas wall", () => {
    // Una sola tarea larga 36 min (self ≥10): es bache, no trabajo verde.
    const rows = [
      { task_id: "t-long", submitted_at: artIso(11, 30), duration_seconds: 36 * 60, attempt_number: 1 },
    ]
    const stats = aggregateMemberDeliveries(rows)
    assert.equal(stats.tareas, 1)
    assert.equal(stats.promedio, 36 * 60)

    const tl = buildDayTimeline(rows)
    // Self excluido del verde (igual que el stacked).
    assert.equal(tl.totals.workSeconds, 0)
    assert.equal(tl.gaps.length, 1)
    assert.equal(tl.gaps[0].kind, "self")

    // La vista deriva workChart de workSeconds (0), no de promedio×tareas (2160).
    // KPIs intactos: tareas/promedio siguen del aggregate.
    const workChartValue = Math.round(tl.totals.workSeconds)
    const legacyWall = Math.round((stats.promedio ?? 0) * stats.tareas)
    assert.equal(workChartValue, 0)
    assert.equal(legacyWall, 36 * 60)
    assert.notEqual(workChartValue, legacyWall)
  })
})
