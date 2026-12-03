/**
 * Ventana de guardias por feriado (T2) — función pura `resolveGuardiasWindow`.
 *
 * Cubre: finde normal (Sáb/Dom), lunes feriado (Sáb/Dom/Lun), viernes feriado
 * (Vie/Sáb/Dom), ambos pegados (Vie..Lun) y entradas inválidas (fallback al
 * finde normal). El `weekendKey` pasa a 3 (o 4) partes; `isValidWeekendKey`
 * sigue aceptando el formato legacy de 2.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"

import {
  isValidWeekendKey,
  resolveGuardiasWindow,
} from "@/lib/actions/guardias-board-core"

const SAT = "2026-09-12"
const SUN = "2026-09-13"
const FRI = "2026-09-11"
const MON = "2026-09-14"

describe("resolveGuardiasWindow", () => {
  it("sin feriado: ventana Sáb..Dom sin día extra (igual que hoy)", () => {
    const window = resolveGuardiasWindow(SAT, SUN, new Set())
    assert.deepEqual(window, {
      extraDay: null,
      startDate: SAT,
      endDate: SUN,
      days: ["saturday", "sunday"],
      dates: ["2026-09-12", "2026-09-13"],
      weekendKey: "2026-09-12|2026-09-13",
    })
    assert.equal(isValidWeekendKey(window.weekendKey), true)
  })

  it("lunes feriado: ventana Sáb..Lun con día extra monday", () => {
    const window = resolveGuardiasWindow(SAT, SUN, new Set([MON]))
    assert.deepEqual(window, {
      extraDay: "monday",
      startDate: SAT,
      endDate: MON,
      days: ["saturday", "sunday", "monday"],
      dates: ["2026-09-12", "2026-09-13", "2026-09-14"],
      weekendKey: "2026-09-12|2026-09-13|2026-09-14",
    })
    assert.equal(isValidWeekendKey(window.weekendKey), true)
  })

  it("viernes feriado: ventana Vie..Dom con día extra friday", () => {
    const window = resolveGuardiasWindow(SAT, SUN, new Set([FRI]))
    assert.deepEqual(window, {
      extraDay: "friday",
      startDate: FRI,
      endDate: SUN,
      days: ["friday", "saturday", "sunday"],
      dates: ["2026-09-11", "2026-09-12", "2026-09-13"],
      weekendKey: "2026-09-11|2026-09-12|2026-09-13",
    })
    assert.equal(isValidWeekendKey(window.weekendKey), true)
  })

  it("ambos pegados: ventana Vie..Lun con los 4 días (extraDay = friday)", () => {
    const window = resolveGuardiasWindow(SAT, SUN, new Set([FRI, MON]))
    assert.deepEqual(window.days, ["friday", "saturday", "sunday", "monday"])
    assert.equal(window.extraDay, "friday")
    assert.equal(window.startDate, FRI)
    assert.equal(window.endDate, MON)
    assert.equal(window.weekendKey, "2026-09-11|2026-09-12|2026-09-13|2026-09-14")
    // 4 partes SÍ es una key válida desde la ventana multi-día (2026-11-04):
    // `resolveGuardiasWindow` ya podía producirla y el validador la rechazaba,
    // así que el tablero no podía persistir un Vie..Lun.
    assert.equal(isValidWeekendKey(window.weekendKey), true)
  })

  it("un feriado que no toca el finde no estira la ventana", () => {
    const window = resolveGuardiasWindow(SAT, SUN, new Set(["2026-09-08"]))
    assert.equal(window.extraDay, null)
    assert.equal(window.startDate, SAT)
    assert.equal(window.endDate, SUN)
  })

  it("fechas inválidas → finde normal defensivo (nunca lanza)", () => {
    const window = resolveGuardiasWindow("nope", SUN, new Set([MON]))
    assert.equal(window.extraDay, null)
    assert.deepEqual(window.days, ["saturday", "sunday"])
  })

it("martes feriado sin lunes: ventana sáb..dom..mar (pedido Meli dic)", () => {
    // 5/12 sáb, 6/12 dom, 8/12 mar feriado; el lunes 7/12 se trabaja.
    const window = resolveGuardiasWindow(
      "2026-12-05",
      "2026-12-06",
      new Set(), // el puente 7/12 se excluye para guardias; 8/12 queda fuera del rango de holidays
      ["2026-12-05", "2026-12-06", "2026-12-08"],
    )
    assert.deepEqual(window.days, ["saturday", "sunday", "tuesday"])
    assert.equal(window.startDate, "2026-12-05")
    assert.equal(window.endDate, "2026-12-08")
    assert.equal(window.extraDay, null)
    assert.equal(isValidWeekendKey(window.weekendKey), true)
  })
})


it("poll extraDate restores Monday when holiday cache is empty; unrelated dates ignored", () => {
  assert.deepEqual(resolveGuardiasWindow("2026-10-10", "2026-10-11", new Set(), "2026-10-12").days, ["saturday", "sunday", "monday"])
  assert.deepEqual(resolveGuardiasWindow("2026-10-10", "2026-10-11", new Set(), "2026-10-19").days, ["saturday", "sunday"])
})

it("encuesta multi-día: la lista de fechas estira la ventana a sáb+dom+lun+mar", () => {
  // Pedido Meli 2026-11-04: sáb 7, dom 8, lun 9, mar 10 (el lunes además feriado).
  const window = resolveGuardiasWindow(
    "2026-11-07",
    "2026-11-08",
    new Set(["2026-11-09"]),
    ["2026-11-07", "2026-11-08", "2026-11-09", "2026-11-10"],
  )
  assert.deepEqual(window.days, ["saturday", "sunday", "monday", "tuesday"])
  assert.equal(window.startDate, "2026-11-07")
  assert.equal(window.endDate, "2026-11-10")
  assert.equal(window.weekendKey, "2026-11-07|2026-11-08|2026-11-09|2026-11-10")
  assert.equal(isValidWeekendKey(window.weekendKey), true)
  // Sin el martes en la lista, la ventana se queda en 3 días.
  assert.deepEqual(
    resolveGuardiasWindow("2026-11-07", "2026-11-08", new Set(["2026-11-09"]), ["2026-11-07", "2026-11-08", "2026-11-09"]).days,
    ["saturday", "sunday", "monday"],
  )
})
