/**
 * Conteo de pausas del modelo NUEVO (regla exacta 2026-09-24).
 *
 * Solo cuentan los gaps que aportan exceso (por encima del máximo tolerable de
 * la tarea y < 10 min → aportan su tramo COMPLETO, modelo bache-overtime-in-tarea
 * 2026-09-30: la tolerancia NO se resta) más los baches (>= 10 min, inter e
 * intra). Los micro-gaps por debajo del máximo tolerable NO se cuentan ni se
 * muestran como pausas, y los cubiertos por otra iniciativa tampoco (son
 * switches, no pausas). La tolerancia NUNCA suma a "libres":
 * `seconds === bacheSeconds + excessNetSeconds + offPeriodSeconds`.
 *
 * Puro, sin DB: `countCountedPauses` + `classifyPieceSeconds` de
 * `@/lib/domain/baches` (la misma función que usan el header de plataforma
 * `MemberTimeline`, el donut y los agregados de planilla del server).
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { classifyPieceSeconds, countCountedPauses } from "@/lib/domain/baches"

const TOLERANCE = 120

describe("classifyPieceSeconds — base del conteo", () => {
  it("micro bajo tolerancia → ignored", () => {
    assert.equal(classifyPieceSeconds(60, TOLERANCE), "ignored")
    assert.equal(classifyPieceSeconds(120, TOLERANCE), "ignored", "el borde (== tolerancia) no aporta")
  })
  it("mayor a tolerancia y menor a 10 min → excess", () => {
    assert.equal(classifyPieceSeconds(121, TOLERANCE), "excess")
    assert.equal(classifyPieceSeconds(599, TOLERANCE), "excess")
  })
  it("10 min o más → bache (inter e intra: la función es agnóstica)", () => {
    assert.equal(classifyPieceSeconds(600, TOLERANCE), "bache")
    assert.equal(classifyPieceSeconds(1000, TOLERANCE), "bache", "intra-tarea >= 10 min también es bache")
  })
  it("tolerancia >= 10 min: el sub-10-min no aporta pero el bache sigue contando", () => {
    assert.equal(classifyPieceSeconds(500, 900), "ignored")
    assert.equal(classifyPieceSeconds(700, 900), "bache", ">= 600 siempre es bache, sin importar la tolerancia")
  })
  it("no positivos o no finitos → ignored", () => {
    assert.equal(classifyPieceSeconds(0, TOLERANCE), "ignored")
    assert.equal(classifyPieceSeconds(-5, TOLERANCE), "ignored")
    assert.equal(classifyPieceSeconds(Number.NaN, TOLERANCE), "ignored")
  })
})

describe("countCountedPauses — micro no cuenta, exceso sí, bache sí", () => {
  it("micro bajo tolerancia no cuenta", () => {
    const totals = countCountedPauses([{ seconds: 45 }, { seconds: 120 }], TOLERANCE)
    assert.deepEqual(totals, {
      count: 0,
      excessCount: 0,
      bacheCount: 0,
      seconds: 0,
      bacheSeconds: 0,
      excessNetSeconds: 0,
      offPeriodSeconds: 0,
    })
  })
  it("exceso sí cuenta (conteo + el tramo COMPLETO, sin restar tolerancia)", () => {
    const totals = countCountedPauses([{ seconds: 300 }], TOLERANCE)
    assert.deepEqual(totals, {
      count: 1,
      excessCount: 1,
      bacheCount: 0,
      seconds: 300,
      bacheSeconds: 0,
      excessNetSeconds: 300,
      offPeriodSeconds: 0,
    })
  })
  it("bache sí cuenta, inter e intra", () => {
    const totals = countCountedPauses([{ seconds: 720 }, { seconds: 1000 }], TOLERANCE)
    assert.deepEqual(totals, {
      count: 2,
      excessCount: 0,
      bacheCount: 2,
      seconds: 1720,
      bacheSeconds: 1720,
      excessNetSeconds: 0,
      offPeriodSeconds: 0,
    })
  })
  it("cubiertos no cuentan aunque sean largos (son switches)", () => {
    const totals = countCountedPauses(
      [
        { seconds: 300, covered: true },
        { seconds: 1800, covered: true },
      ],
      TOLERANCE,
    )
    assert.deepEqual(totals, {
      count: 0,
      excessCount: 0,
      bacheCount: 0,
      seconds: 0,
      bacheSeconds: 0,
      excessNetSeconds: 0,
      offPeriodSeconds: 0,
    })
  })
  it("mixto: agrega excesos (tramo completo) + baches y excluye micros y cubiertos", () => {
    const totals = countCountedPauses(
      [
        { seconds: 60 }, // micro → fuera
        { seconds: 300 }, // exceso → aporta 300
        { seconds: 599 }, // exceso → aporta 599
        { seconds: 600 }, // bache → cuenta
        { seconds: 400, covered: true }, // cubierto → fuera
      ],
      TOLERANCE,
    )
    assert.deepEqual(totals, {
      count: 3,
      excessCount: 2,
      bacheCount: 1,
      seconds: 300 + 599 + 600,
      bacheSeconds: 600,
      excessNetSeconds: 300 + 599,
      offPeriodSeconds: 0,
    })
  })

  it("desglose 3 vías: seconds = baches + neto + fuera de período (neto, sin tolerancia)", () => {
    const totals = countCountedPauses(
      [
        { seconds: 900, period: "morning" }, // bache
        { seconds: 300, period: "morning" }, // exceso in-period: neto 180
        { seconds: 420, period: null }, // exceso fuera de período: neto 300
        { seconds: 60, period: "morning" }, // micro → fuera
      ],
      TOLERANCE,
    )
    assert.equal(totals.count, 3)
    assert.equal(totals.excessCount, 2)
    assert.equal(totals.bacheCount, 1)
    assert.equal(totals.seconds, totals.bacheSeconds + totals.excessNetSeconds + totals.offPeriodSeconds)
    assert.deepEqual(
      [totals.bacheSeconds, totals.excessNetSeconds, totals.offPeriodSeconds],
      [900, 300, 420],
    )
  })

  it("sin período (forma legacy) el exceso cuenta como neto en período", () => {
    const totals = countCountedPauses([{ seconds: 300, period: undefined }], TOLERANCE)
    assert.equal(totals.seconds, 300)
    assert.equal(totals.excessNetSeconds, 300)
    assert.equal(totals.offPeriodSeconds, 0)
  })
})
