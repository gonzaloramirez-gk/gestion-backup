/**
 * Línea de score del share (DayEnd). BUG 2026-10-26: el total de intentos
 * estaba hardcodeado en 6, así que en la liga de 6 letras (8 intentos) el
 * texto que se comparte mentía.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { shareScoreLine } from "@/components/wordle-real/share"

describe("score del share según los intentos de la liga", () => {
  it("5 letras / 6 intentos: usa el total vigente", () => {
    assert.equal(
      shareScoreLine({ won: true, attemptsUsed: 2, score: 5, hintUsed: false }, 6),
      "2/6 · 5 pts",
    )
  })
  it("6 letras / 8 intentos: no hardcodea 6", () => {
    assert.equal(
      shareScoreLine({ won: true, attemptsUsed: 3, score: 6, hintUsed: false }, 8),
      "3/8 · 6 pts",
    )
  })
  it("con pista agrega el indicador", () => {
    assert.match(shareScoreLine({ won: true, attemptsUsed: 1, score: 1, hintUsed: true }, 6), /💡/)
  })
  it("derrota: X sobre el total vigente", () => {
    assert.equal(
      shareScoreLine({ won: false, attemptsUsed: 6, score: 0, hintUsed: false }, 6),
      "X/6 · 0 pts",
    )
    assert.equal(
      shareScoreLine({ won: false, attemptsUsed: 8, score: 0, hintUsed: false }, 8),
      "X/8 · 0 pts",
    )
  })
})
