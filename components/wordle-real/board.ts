import type { TileState } from "./GameContext"

/**
 * Lógica pura del tablero (sin React, testeable en node).
 *
 * `revealCount` = cuántos tiles de una fila ya se “dieron vuelta”. `KeyTile`
 * pinta verde/amarillo/gris solo cuando el tile está revelado; si no, lo deja
 * en "tbd" (sin color).
 *
 * BUG 2026-10-20: `Game` pasaba un 5 hardcodeado para las filas ya evaluadas.
 * Con palabras de 6 letras el último tile (índice 5) quedaba con
 * `revealed = 5 < 5 = false` y perdía el color al terminar la animación.
 */
export function revealCountForRow(
  rowNum: number,
  reveal: { row: number; count: number } | null,
  evaluations: readonly (readonly TileState[] | null)[],
  wordLength: number,
): number {
  if (reveal && reveal.row === rowNum) return reveal.count
  return evaluations[rowNum] ? wordLength : 0
}
