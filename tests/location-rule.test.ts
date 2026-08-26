/**
 * Regla de cambio de ubicación (M2) — dominio puro, sin DB.
 *
 * Misma semántica que el detector de notifications (réplica exacta del
 * window de 8 del detector): la ubicación actual es "nueva" si no está
 * entre las 4 previas non-null y existe al menos 1 previa. El dashboard
 * /pm evalúa esta regla como lectura; el detector la escribe por evento.
 *
 * También cubre `utcMinutesOfDay` (lib/domain/date): la base del umbral M1
 * SIN LATE_LOGIN_CUTOFF (primer ingreso > 12*60+25 minutos UTC = 09:25 ART).
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"

import {
  LOCATION_HISTORY_WINDOW,
  LOCATION_PREVIOUS_COUNT,
  previousLocations,
  isLocationChange,
} from "@/lib/domain/location"
import { utcMinutesOfDay } from "@/lib/domain/date"

describe("previousLocations — window de 8, 4 previas non-null", () => {
  it("filtra null y toma las 4 más recientes de 8 (orden desc)", () => {
    // Historia desc (más reciente primero), 8 entradas, 2 null.
    const history: Array<string | null> = [
      "Buenos Aires, Buenos Aires",
      null,
      "Córdoba, Córdoba",
      "Buenos Aires, Buenos Aires",
      null,
      "Rosario, Santa Fe",
      "Mendoza, Mendoza",
      "Salta, Salta",
    ]
    const result = previousLocations(history)
    // Non-null en orden desc: BA, Córdoba, BA, Rosario, Mendoza, Salta → slice 4.
    assert.deepEqual(result, [
      "Buenos Aires, Buenos Aires",
      "Córdoba, Córdoba",
      "Buenos Aires, Buenos Aires",
      "Rosario, Santa Fe",
    ])
    assert.equal(result.length, LOCATION_PREVIOUS_COUNT)
  })

  it("todas null → lista vacía", () => {
    assert.deepEqual(previousLocations([null, null, null]), [])
  })

  it("window de 8: más de 8 entradas solo miran las 8 más recientes", () => {
    const history: Array<string | null> = Array.from({ length: 10 }, (_, i) => `Lugar ${i}`)
    // 10 entradas non-null: slice(0,4) toma las 4 primeras (las más recientes).
    assert.deepEqual(previousLocations(history), ["Lugar 0", "Lugar 1", "Lugar 2", "Lugar 3"])
    assert.equal(LOCATION_HISTORY_WINDOW, 8)
  })
})

describe("isLocationChange — ≥1 previa y no incluida", () => {
  it("ubicación nueva (no está en las previas) → true", () => {
    const prev = ["Buenos Aires, Buenos Aires", "Córdoba, Córdoba", "Rosario, Santa Fe", "Mendoza, Mendoza"]
    assert.equal(isLocationChange(prev, "Salta, Salta"), true)
  })

  it("ubicación conocida (está en las previas) → false", () => {
    const prev = ["Buenos Aires, Buenos Aires", "Córdoba, Córdoba", "Rosario, Santa Fe", "Mendoza, Mendoza"]
    assert.equal(isLocationChange(prev, "Córdoba, Córdoba"), false)
  })

  it("sin historial previo → false (no hay contra qué comparar)", () => {
    assert.equal(isLocationChange([], "Salta, Salta"), false)
  })
})

describe("utcMinutesOfDay — base del umbral M1 sin cutoff", () => {
  it("13:00 UTC = 780 min > 12*60+25 → tarde sin LATE_LOGIN_CUTOFF (figura)", () => {
    assert.equal(utcMinutesOfDay("2026-08-12T13:00:00.000Z"), 13 * 60)
    assert.ok(utcMinutesOfDay("2026-08-12T13:00:00.000Z") > 12 * 60 + 25)
  })

  it("10:00 UTC = 600 min ≤ umbral → a horario; 09:00 UTC no figura", () => {
    assert.equal(utcMinutesOfDay("2026-08-12T10:00:00.000Z"), 600)
    assert.ok(utcMinutesOfDay("2026-08-12T10:00:00.000Z") <= 12 * 60 + 25)
    assert.ok(utcMinutesOfDay("2026-08-12T09:00:00.000Z") <= 12 * 60 + 25)
  })

  it("timestamp inválido → -1 (nunca cuenta como tardío)", () => {
    assert.equal(utcMinutesOfDay("no-es-fecha"), -1)
  })
})