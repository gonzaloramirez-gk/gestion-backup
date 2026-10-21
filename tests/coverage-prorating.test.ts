/**
 * Primitiva de cobertura prorrateada (paridad baches PM ↔ supervisor,
 * 2026-10-20). Caso real: bache self 15:25:20→17:12:41 (5541 s netos) con UNA
 * sesión de captcha 15:44→15:59 (900 s) dentro. Antes se descartaba el hueco
 * entero (92′ → 0); ahora restan 900 s y quedan 4641 s de bache.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
  coverageIntervalsFromDaySeconds,
  coverageSecondsOf,
  splitRangeByCoverage,
} from "@/lib/domain/coverage"

const MIN = 60_000
const at = (h: number, m: number, s = 0): number => ((h * 60 + m) * 60 + s) * 1000

describe("splitRangeByCoverage — prorrateo por solape real", () => {
  it("sin cobertura devuelve el rango intacto como no cubierto", () => {
    const split = splitRangeByCoverage(at(15, 25), at(17, 12), [])
    assert.equal(split.coveredSeconds, 0)
    assert.deepEqual(split.names, [])
    assert.equal(split.covered.length, 0)
    assert.equal(split.uncovered.length, 1)
    assert.equal(split.uncovered[0]!.fromMs, at(15, 25))
    assert.equal(split.uncovered[0]!.toMs, at(17, 12))
  })

  it("caso 2026-10-20: 15′ de captcha dentro de 92′ restan solo 15′", () => {
    const split = splitRangeByCoverage(at(15, 25, 20), at(17, 12, 41), [
      { startMs: at(15, 44, 57), endMs: at(15, 59, 27), initiativeName: "Captcha" },
    ])
    assert.equal(split.coveredSeconds, 870, "14.5′ reales de la sesión")
    assert.deepEqual(split.names, ["Captcha"])
    assert.equal(split.covered.length, 1)
    assert.equal(split.uncovered.length, 2)
    assert.equal(split.uncovered.reduce((sum, part) => sum + part.seconds, 0), 6441 - 870)
  })

  it("cobertura total deja 0 no cubierto", () => {
    const split = splitRangeByCoverage(at(9, 0), at(10, 0), [
      { startMs: at(8, 0), endMs: at(11, 0), initiativeName: "Otra" },
    ])
    assert.equal(split.coveredSeconds, 3600)
    assert.equal(split.uncovered.length, 0)
    assert.deepEqual(split.names, ["Otra"])
  })

  it("dos fuentes solapadas se unen y no se descuentan dos veces", () => {
    const split = splitRangeByCoverage(at(9, 0), at(10, 0), [
      { startMs: at(9, 10), endMs: at(9, 40), initiativeName: "A" },
      { startMs: at(9, 30), endMs: at(9, 50), initiativeName: "B" },
    ])
    assert.equal(split.coveredSeconds, 2400, "09:10→09:50 = 40′")
    assert.deepEqual(split.names, ["A", "B"])
    assert.equal(split.covered.length, 1)
    assert.deepEqual(split.covered[0]!.names, ["A", "B"])
  })

  it("tocar el borde no cubre (solape estricto de interiores)", () => {
    const split = splitRangeByCoverage(at(9, 0), at(9, 30), [
      { startMs: at(8, 30), endMs: at(9, 0), initiativeName: "Cola" },
      { startMs: at(9, 30), endMs: at(10, 0), initiativeName: "Cabeza" },
    ])
    assert.equal(split.coveredSeconds, 0)
    assert.equal(split.uncovered.length, 1)
  })

  it("tramo de cobertura que arranca con segundos dentro del borde interior sí cubre", () => {
    const split = splitRangeByCoverage(at(9, 21, 45), at(10, 33, 10), [
      { startMs: at(9, 20), endMs: at(9, 21, 45), initiativeName: "M6" },
    ])
    assert.equal(split.coveredSeconds, 0, "termina exacto en el inicio: borde, no interior")
    const withTail = splitRangeByCoverage(at(9, 21, 0), at(10, 33, 0), [
      { startMs: at(9, 20), endMs: at(9, 25, 0), initiativeName: "M6" },
    ])
    assert.equal(withTail.coveredSeconds, 240)
  })

  it("sin nombre usa el label de fallback", () => {
    const split = splitRangeByCoverage(at(9, 0), at(10, 0), [
      { startMs: at(9, 10), endMs: at(9, 20) },
    ])
    assert.deepEqual(split.names, ["otra iniciativa"])
  })

  it("rango inválido no inventa tramos", () => {
    assert.deepEqual(splitRangeByCoverage(at(10, 0), at(9, 0), []), {
      covered: [],
      uncovered: [],
      coveredSeconds: 0,
      names: [],
    })
  })

  it("coverageSecondsOf devuelve el solape real", () => {
    assert.equal(
      coverageSecondsOf(at(9, 0), at(10, 0), [
        { startMs: at(9, 15), endMs: at(9, 45), initiativeName: "A" },
      ]),
      30 * 60,
    )
  })
})

describe("coverageIntervalsFromDaySeconds", () => {
  it("proyecta segundos del día a ms sobre la medianoche ART", () => {
    const midnight = Date.UTC(2026, 9, 20, 3, 0, 0)
    const out = coverageIntervalsFromDaySeconds(
      [{ startSec: 9 * 3600, endSec: 10 * 3600, name: "Captcha" }],
      midnight,
    )
    assert.deepEqual(out, [
      { startMs: midnight + 9 * 3600 * 1000, endMs: midnight + 10 * 3600 * 1000, initiativeName: "Captcha" },
    ])
  })

  it("sin medianoche no proyecta", () => {
    assert.deepEqual(coverageIntervalsFromDaySeconds([{ startSec: 1, endSec: 2, name: "X" }], null), [])
  })
})
