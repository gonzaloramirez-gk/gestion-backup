/**
 * Ventana laboral del sync-worker (scripts/sync-worker.ts) — tests puros de
 * isWorkTime (lib/domain/date.ts, ya pura: fecha fija → resultado
 * determinista, TZ fijada a America/Argentina/Buenos_Aires = UTC-3 sin DST,
 * sin parámetro tz extra necesario).
 *
 * Regla: lun–vie 09:00–18:00 ART, sáb–dom 09:00–13:00 ART. Fuera de ventana
 * el worker no hace sync ni notifica (early-return antes de notificar).
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"

import { isWorkTime } from "@/lib/domain/date"

// ART = UTC-3 todo el año (sin DST): 09:00 ART == 12:00 UTC.
const at = (isoUtc: string): Date => new Date(isoUtc)

describe("isWorkTime — ventana laboral del worker (ART)", () => {
  it("lun–vie: adentro 09:00–18:00", () => {
    // Viernes 2026-09-04.
    assert.equal(isWorkTime(at("2026-09-04T12:00:00.000Z")), true) // 09:00 ART (borde inclusivo)
    assert.equal(isWorkTime(at("2026-09-04T15:00:00.000Z")), true) // 12:00 ART
    assert.equal(isWorkTime(at("2026-09-04T20:59:00.000Z")), true) // 17:59 ART
  })

  it("lun–vie: afuera antes de las 09:00 y desde las 18:00", () => {
    assert.equal(isWorkTime(at("2026-09-04T11:59:00.000Z")), false) // 08:59 ART
    assert.equal(isWorkTime(at("2026-09-04T21:00:00.000Z")), false) // 18:00 ART (borde exclusivo)
    assert.equal(isWorkTime(at("2026-09-04T02:00:00.000Z")), false) // 23:00 ART del jueves
  })

  it("sáb–dom: adentro 09:00–13:00", () => {
    assert.equal(isWorkTime(at("2026-09-05T12:00:00.000Z")), true) // sáb 09:00 ART (borde inclusivo)
    assert.equal(isWorkTime(at("2026-09-05T15:00:00.000Z")), true) // sáb 12:00 ART
    assert.equal(isWorkTime(at("2026-09-06T14:00:00.000Z")), true) // dom 11:00 ART
  })

  it("sáb–dom: afuera desde las 13:00 y de madrugada", () => {
    assert.equal(isWorkTime(at("2026-09-05T16:00:00.000Z")), false) // sáb 13:00 ART (borde exclusivo)
    assert.equal(isWorkTime(at("2026-09-05T19:00:00.000Z")), false) // sáb 16:00 ART
    assert.equal(isWorkTime(at("2026-09-06T11:00:00.000Z")), false) // dom 08:00 ART
    assert.equal(isWorkTime(at("2026-09-07T02:00:00.000Z")), false) // dom 23:00 ART
  })
})
