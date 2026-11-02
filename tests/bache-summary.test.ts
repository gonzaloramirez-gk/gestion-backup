/**
 * Unit de la capa pura compartida (seguimiento-baches-consistency T3 — R2/R3/R6;
 * rework-baches R2/R4, 2026-09-24).
 *
 * Cubre el motor canónico de `@/lib/domain/bache-summary`:
 * - `summarizeInitiativeDay`: tope de 1 h por período y cero doble conteo
 *   (una pieza ≥10 min ES bache y aporta 0 exceso).
 * - `summarizeBacheTotals`: neto minutes-aware (piso 10 min sobre el residuo).
 * - `splitByCoverage`: cobertura inyectada → bache vs switch.
 * - re-export del formato canónico (`bacheMinutes`/`formatBacheMinutes`).
 *
 * Offline: node:test puro, sin BD (ART = UTC−3 fijo).
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
  bacheMinutes,
  formatBacheMinutes,
  splitByCoverage,
  summarizeBacheTotals,
  summarizeInitiativeDay,
  type CanonicalBacheWindow,
} from "@/lib/domain/bache-summary"

const DATE = "2026-09-24"

/** Minuto del día ART → ms UTC (ART = UTC−3, sin DST). */
function artMs(totalMinutes: number): number {
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return Date.UTC(2026, 8, 24, hours + 3, minutes)
}

function gapTask(startMin: number, endMin: number) {
  return { startMs: artMs(startMin), endMs: artMs(endMin) }
}

type FixtureInterval = { startMs: number; endMs: number }

/** Día con huecos de `gapMinutes` separados por tareas de 1 min (n huecos). */
function dayWithGaps(firstStartMin: number, gapMinutes: number, count: number): FixtureInterval[] {
  const intervals: FixtureInterval[] = []
  const step = gapMinutes + 1
  for (let i = 0; i <= count; i += 1) {
    const start = firstStartMin + i * step
    intervals.push(gapTask(start, start + 1))
  }
  return intervals
}

describe("summarizeInitiativeDay — tope y cero doble conteo", () => {
  it("10 huecos de 9 min en la mañana → bucket capeado a 1 h", () => {
    // 10 huecos de 9 min (540 s) > M=120 → aportan el G COMPLETO = 5400 s crudos.
    const intervals = dayWithGaps(9 * 60 + 16, 9, 10)
    const { baches, excessByPeriod } = summarizeInitiativeDay({
      date: DATE,
      intervals,
      maxToleranceSeconds: 120,
    })
    assert.equal(baches.length, 0, "los huecos sub-10-min no son bache")
    const morning = excessByPeriod.find((bucket) => bucket.period === "morning")
    const afternoon = excessByPeriod.find((bucket) => bucket.period === "afternoon")
    assert.equal(morning?.excessSeconds, 3600, "tope de 1 h por período, sin arrastre")
    assert.equal(afternoon?.excessSeconds, 0)
  })

  it("hueco de 12 min → es bache y aporta 0 exceso (regla dura R4)", () => {
    const intervals = [gapTask(9 * 60 + 16, 9 * 60 + 17), gapTask(9 * 60 + 29, 9 * 60 + 30)]
    const { baches, excessByPeriod } = summarizeInitiativeDay({
      date: DATE,
      intervals,
      maxToleranceSeconds: 120,
    })
    assert.equal(baches.length, 1)
    assert.equal(baches[0]?.seconds, 12 * 60)
    assert.equal(baches[0]?.kind, "gap")
    assert.equal(excessByPeriod.length, 0, "un hueco bache no genera exceso")
  })

  it("día mixto: 12 min de bache + 9 min de exceso", () => {
    const intervals = [
      gapTask(9 * 60 + 16, 9 * 60 + 17),
      gapTask(9 * 60 + 29, 9 * 60 + 30), // hueco 12 min (bache)
      gapTask(9 * 60 + 39, 9 * 60 + 40), // hueco 9 min (exceso)
    ]
    const { baches, excessByPeriod } = summarizeInitiativeDay({
      date: DATE,
      intervals,
      maxToleranceSeconds: 120,
    })
    assert.equal(baches.length, 1)
    assert.equal(baches[0]?.seconds, 12 * 60)
    assert.equal(excessByPeriod.find((b) => b.period === "morning")?.excessSeconds, 9 * 60, "G completo")
  })
})

describe("summarizeBacheTotals — neto minutes-aware", () => {
  it("residuo ≥ piso cuenta; full justificado no", () => {
    const totals = summarizeBacheTotals({
      baches: [
        { seconds: 1500, justified: true, justifiedSeconds: 900 }, // residuo 600
        { seconds: 1200, justified: true, justifiedSeconds: 1200 }, // full
      ],
      excessByPeriod: [],
      justifiedExcessSeconds: 0,
    })
    assert.equal(totals.bacheSeconds, 2700)
    assert.equal(totals.justifiedSeconds, 2100)
    assert.equal(totals.justifiedCount, 1)
    assert.equal(totals.partialCount, 1)
    assert.equal(totals.netCount, 1)
    assert.equal(totals.netSeconds, 600)
  })
})

describe("splitByCoverage — cobertura inyectada", () => {
  function window(fromMin: number, toMin: number): CanonicalBacheWindow {
    return {
      date: DATE,
      fromMs: artMs(fromMin),
      toMs: artMs(toMin),
      from: "09:05",
      to: "09:40",
      seconds: (toMin - fromMin) * 60,
      kind: "gap",
    }
  }

  it("ventana cubierta → switch con nombres; prorrateo por solape real", () => {
    const { baches, switches } = splitByCoverage([window(9 * 60 + 5, 9 * 60 + 40)], () => ({
      names: ["Otra iniciativa"],
      coveredSeconds: 35 * 60,
    }))
    assert.equal(baches.length, 0)
    assert.equal(switches.length, 1)
    assert.equal(switches[0]?.seconds, 35 * 60)
    assert.deepEqual(switches[0]?.coveredBy, ["Otra iniciativa"])
    assert.equal(switches[0]?.date, DATE)
  })

  it("cobertura PARCIAL → resta solo el solape y deja el remanente", () => {
    const { baches, switches } = splitByCoverage([window(9 * 60 + 5, 9 * 60 + 40)], () => ({
      names: ["Captcha"],
      coveredSeconds: 15 * 60,
    }))
    assert.equal(switches.length, 1)
    assert.equal(switches[0]?.seconds, 15 * 60)
    assert.equal(baches.length, 1)
    assert.equal(baches[0]?.seconds, 20 * 60)
  })

  it("ventana sin cobertura → bache intacto", () => {
    const { baches, switches } = splitByCoverage([window(9 * 60 + 5, 9 * 60 + 40)], () => ({
      names: [],
      coveredSeconds: 0,
    }))
    assert.equal(baches.length, 1)
    assert.equal(baches[0]?.seconds, 35 * 60)
    assert.equal(switches.length, 0)
  })
})

describe("re-export del formato canónico", () => {
  it("1490 s → \"25 min\" (round, no floor) y null → \"—\"", () => {
    assert.equal(bacheMinutes(1490), 25)
    assert.equal(formatBacheMinutes(1490), "25 min")
    assert.equal(formatBacheMinutes(null), "—")
  })
})
