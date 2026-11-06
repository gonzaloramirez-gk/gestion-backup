/**
 * Pantalla del shell del wordle (extraído de `WordleApp` para poder testearlo).
 *
 * BUG 2026-10-26: con `status !== "ok"` (finde, sin palabra, no arrancó, palabra
 * mal configurada) el shell renderizaba `<Game/>` porque `playDate` siempre
 * viene: el tablero quedaba vacío y no respondía. El mensaje de estado era
 * inalcanzable.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { screenForPlayState, statusMessageFor } from "@/components/wordle-real/screen"

describe("pantalla según el estado del día", () => {
  it("día jugable y en curso => tablero", () => {
    assert.equal(
      screenForPlayState({ status: "ok", ended: false, alreadyPlayed: false }),
      "game",
    )
  })
  it("terminó la partida de hoy => day-end", () => {
    assert.equal(screenForPlayState({ status: "ok", ended: true, alreadyPlayed: false }), "day-end")
  })
  it("ya jugó (recarga) => day-end", () => {
    assert.equal(screenForPlayState({ status: "ok", ended: false, alreadyPlayed: true }), "day-end")
  })
  it("fin de liga => podio", () => {
    assert.equal(
      screenForPlayState({ status: "finished", ended: false, alreadyPlayed: false }),
      "podium",
    )
  })
  for (const status of ["paused_weekend", "paused_holiday", "no_word", "not_started", "misconfigured_word"]) {
    it(`${status} => mensaje (nunca tablero vacío)`, () => {
      assert.equal(screenForPlayState({ status, ended: false, alreadyPlayed: false }), "message")
    })
  }
})

describe("mensajes de estado", () => {
  it("finde: avisa que se juega el lunes", () => {
    assert.match(statusMessageFor("paused_weekend"), /lunes/i)
  })
  it("feriado: avisa que la liga descansa", () => {
    assert.match(statusMessageFor("paused_holiday"), /feriado/i)
  })
  it("liga terminada", () => {
    assert.match(statusMessageFor("finished"), /termin/i)
  })
  it("sin palabra / no arrancó: habla de la palabra", () => {
    assert.match(statusMessageFor("no_word"), /palabra/i)
    assert.match(statusMessageFor("not_started"), /palabra/i)
  })
  it("palabra mal configurada: no cae en el mensaje genérico", () => {
    assert.match(statusMessageFor("misconfigured_word"), /gonza|configurada/i)
  })
  it("siempre devuelve un mensaje no vacío", () => {
    for (const status of ["ok", "", "otro"]) {
      assert.ok(statusMessageFor(status).length > 0)
    }
  })
})
