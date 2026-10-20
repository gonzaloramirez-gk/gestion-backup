/**
 * Bug reportado 2026-10-20: "si la palabra es de 6, el color de la última
 * palabra del tablero no se pinta ni de verde ni gris ni amarillo".
 *
 * Causa: en `Game.tsx` el `revealCount` de una fila ya evaluada estaba
 * hardcodeado en 5. Con 6 letras el último tile quedaba con `revealed=false`
 * y `KeyTile` lo devolvía a "tbd" (sin color) al terminar la animación.
 *
 * Estos tests fijan el invariante para 4, 5 y 6: una fila evaluada debe
 * revelar TODOS sus tiles, y el índice del último tile siempre tiene que ser
 * menor que el count.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { revealCountForRow } from "@/components/wordle-real/board"

const tiles = (n: number) => Array.from({ length: n }, () => "correct" as const)

describe("revealCountForRow: filas ya evaluadas", () => {
  for (const wordLength of [4, 5, 6]) {
    it(`con ${wordLength} letras revela la fila completa`, () => {
      const evaluations = [tiles(wordLength), null]
      const count = revealCountForRow(0, null, evaluations, wordLength)
      assert.equal(count, wordLength)
      assert.ok(wordLength - 1 < count, `el último tile (índice ${wordLength - 1}) debe quedar revelado`)
    })
  }

  it("con 6 letras NO se queda en 5 (regresión del bug)", () => {
    const evaluations = [tiles(6), null]
    assert.equal(revealCountForRow(0, null, evaluations, 6), 6)
  })

  it("una fila sin jugar no revela nada", () => {
    assert.equal(revealCountForRow(3, null, [null, null, null, null], 6), 0)
  })
})

describe("revealCountForRow: animación", () => {
  it("durante el reveal manda el count de la animación", () => {
    const evaluations = [tiles(6), null]
    assert.equal(revealCountForRow(0, { row: 0, count: 3 }, evaluations, 6), 3)
  })

  it("el reveal de otra fila no afecta a la fila evaluada", () => {
    const evaluations = [tiles(6), null]
    assert.equal(revealCountForRow(0, { row: 1, count: 2 }, evaluations, 6), 6)
  })

  it("con count igual al largo, el último tile queda revelado", () => {
    const evaluations = [tiles(6), null]
    const count = revealCountForRow(0, { row: 0, count: 6 }, evaluations, 6)
    assert.ok(5 < count)
  })
})
