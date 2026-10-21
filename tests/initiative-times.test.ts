/**
 * Puros de la vista de tiempos por iniciativa (S4/S5): horario típico
 * (segundos-del-día ART, promedio, formato HH:MM) y cascada bruto/bache/
 * justificado/pendiente/neto con clamps.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
  artSecondsOfIsoUtc,
  averageSecondsOfDay,
  computeInitiativeTimeTotals,
  computeUserTimeValues,
  formatSecondsOfDayHm,
  overlapIntervalSeconds,
  sheetWallSecondsOfDay,
  unionIntervalSeconds,
} from "@/lib/domain/initiative-times"

describe("initiative-times — horario típico (S5)", () => {
  it("artSecondsOfIsoUtc: ISO UTC → segundos del día ART (UTC−3)", () => {
    assert.equal(artSecondsOfIsoUtc("2026-08-10T12:14:30.000Z"), 9 * 3600 + 14 * 60 + 30)
    assert.equal(artSecondsOfIsoUtc("2026-08-10T03:00:00.000Z"), 0, "medianoche ART = 03:00 UTC")
    assert.equal(artSecondsOfIsoUtc(null), null)
    assert.equal(artSecondsOfIsoUtc("no-es-fecha"), null)
  })

  it("sheetWallSecondsOfDay: 'YYYY-MM-DD HH:MM:SS' ya es wall ART", () => {
    assert.equal(sheetWallSecondsOfDay("2026-08-10 09:14:22"), 9 * 3600 + 14 * 60 + 22)
    assert.equal(sheetWallSecondsOfDay("2026-08-10T09:14:22"), null, "el formato de planilla exige el espacio")
    assert.equal(sheetWallSecondsOfDay("2026-08-10 25:00:00"), null, "hora imposible")
    assert.equal(sheetWallSecondsOfDay(null), null)
  })

  it("averageSecondsOfDay: promedio redondeado; null sin días", () => {
    assert.equal(averageSecondsOfDay([]), null)
    assert.equal(averageSecondsOfDay([3600, 5400]), 4500)
    assert.equal(averageSecondsOfDay([3600, 3601]), 3601, "0.5 redondea arriba")
  })

  it("formatSecondsOfDayHm: HH:MM con minuto redondeado y clamp final", () => {
    assert.equal(formatSecondsOfDayHm(9 * 3600 + 14 * 60 + 30), "09:15", "30 s → minuto arriba")
    assert.equal(formatSecondsOfDayHm(0), "00:00")
    assert.equal(formatSecondsOfDayHm(86399), "23:59", "nunca 24:00")
    assert.equal(formatSecondsOfDayHm(null), "—")
  })
})

describe("initiative-times — unión y solapado de intervalos", () => {
  const iv = (startMs: number, endMs: number) => ({ startMs, endMs })

  it("unionIntervalSeconds: los intervalos solapados cuentan una sola vez", () => {
    assert.equal(unionIntervalSeconds([]), 0)
    assert.equal(unionIntervalSeconds([iv(0, 1000)]), 1)
    assert.equal(unionIntervalSeconds([iv(0, 1000), iv(2000, 3000)]), 2)
    assert.equal(unionIntervalSeconds([iv(0, 2000), iv(1000, 3000)]), 3, "solape 1s..2s")
    assert.equal(unionIntervalSeconds([iv(0, 1000), iv(2000, 3000), iv(2500, 4000)]), 3)
  })

  it("overlapIntervalSeconds: intersección medida contra la unión de las otras", () => {
    assert.equal(overlapIntervalSeconds([], [iv(0, 1000)]), 0)
    assert.equal(overlapIntervalSeconds([iv(0, 2000)], []), 0)
    assert.equal(overlapIntervalSeconds([iv(0, 2000)], [iv(1000, 3000)]), 1)
    assert.equal(
      overlapIntervalSeconds([iv(0, 1000), iv(2000, 3000)], [iv(500, 2500)]),
      1,
      "0,5 s en 500..1000 + 0,5 s en 2000..2500",
    )
    assert.equal(
      overlapIntervalSeconds([iv(0, 3000)], [iv(0, 1000), iv(1000, 2000)]),
      2,
      "la unión de las otras evita el doble conteo interno",
    )
  })
})

describe("initiative-times — cascada (S4/S6)", () => {
  it("computeUserTimeValues: pendiente = bache − justificado (clamp 0); neto = bruto − pendiente (clamp 0)", () => {
    assert.deepEqual(computeUserTimeValues({ brutoSeconds: 8000, bacheSeconds: 1000, justSeconds: 400 }), {
      pendienteSeconds: 600,
      netoSeconds: 7400,
    })
    assert.deepEqual(
      computeUserTimeValues({ brutoSeconds: 8000, bacheSeconds: 1000, justSeconds: 1200 }),
      { pendienteSeconds: 0, netoSeconds: 8000 },
      "sobre-justificado no resta",
    )
    assert.deepEqual(
      computeUserTimeValues({ brutoSeconds: 500, bacheSeconds: 900, justSeconds: 0 }),
      { pendienteSeconds: 900, netoSeconds: 0 },
      "el neto nunca queda negativo",
    )
    assert.deepEqual(
      computeUserTimeValues({
        brutoSeconds: 8000,
        bacheSeconds: 1000,
        justSeconds: 400,
        excesoSeconds: 300,
        excesoPendienteSeconds: 120,
      }),
      { pendienteSeconds: 720, netoSeconds: 7280 },
      "el exceso pendiente suma al pendiente (conjunto bache + exceso)",
    )
  })

  it("computeInitiativeTimeTotals: suma por usuario con los mismos clamps", () => {
    assert.deepEqual(
      computeInitiativeTimeTotals([
        { brutoSeconds: 8000, bacheSeconds: 1000, justSeconds: 400 },
        { brutoSeconds: 500, bacheSeconds: 900, justSeconds: 0 },
      ]),
      {
        brutoSeconds: 8500,
        pausasSeconds: 0,
        bacheSeconds: 1900,
        justSeconds: 400,
        excesoSeconds: 0,
        pendienteSeconds: 1500,
        netoSeconds: 7400,
      },
    )
    assert.deepEqual(computeInitiativeTimeTotals([]), {
      brutoSeconds: 0,
      pausasSeconds: 0,
      bacheSeconds: 0,
      justSeconds: 0,
      excesoSeconds: 0,
      pendienteSeconds: 0,
      netoSeconds: 0,
    })
  })
})
