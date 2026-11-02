/**
 * Jugadores de test ocultos del ranking público (pedido 2026-10-26: "el usuario
 * test gonzalo.ramirez@grupokelsoft.com no aparezca en el ranking; soy yo y
 * quiero testear producción").
 *
 * Se configuran por env `WORDLE_RANKING_HIDDEN_EMAILS` (coma/espacio/;). Siguen
 * jugando y su partida se registra: solo desaparecen del ranking que ven los
 * usuarios (y del podio final). /juridico los sigue mostrando como admin.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { rankingRowsWithOwn } from "@/lib/wordle/league"
import { filterHiddenFromRanking, hiddenRankingEmails } from "@/lib/wordle/ranking"

describe("emails ocultos del ranking", () => {
  it("sin variable => nadie oculto", () => {
    assert.deepEqual([...hiddenRankingEmails(undefined)], [])
    assert.deepEqual([...hiddenRankingEmails("")], [])
    assert.deepEqual([...hiddenRankingEmails("   ")], [])
  })

  it("normaliza a minúsculas y acepta coma, punto y coma o espacios", () => {
    const set = hiddenRankingEmails(" Gonzalo.Ramirez@Grupokelsoft.com , test2@x.com;  test3@x.com ")
    assert.deepEqual([...set].sort(), [
      "gonzalo.ramirez@grupokelsoft.com",
      "test2@x.com",
      "test3@x.com",
    ])
  })
})

describe("filtro del ranking", () => {
  const rows = [
    { email: "ana@x.com", total: 30 },
    { email: "gonzalo.ramirez@grupokelsoft.com", total: 20 },
    { email: "beto@x.com", total: 10 },
  ]

  it("saca al jugador de test sin tocar el orden del resto", () => {
    const hidden = hiddenRankingEmails("gonzalo.ramirez@grupokelsoft.com")
    assert.deepEqual(
      filterHiddenFromRanking(rows, hidden).map((r) => r.email),
      ["ana@x.com", "beto@x.com"],
    )
  })

  it("compara sin importar mayúsculas", () => {
    const hidden = hiddenRankingEmails("GONZALO.RAMIREZ@grupokelsoft.com")
    assert.equal(filterHiddenFromRanking(rows, hidden).length, 2)
  })

  it("sin ocultos devuelve todo", () => {
    assert.equal(filterHiddenFromRanking(rows, new Set()).length, 3)
  })

  it("el jugador oculto tampoco aparece como fila propia", () => {
    const hidden = hiddenRankingEmails("gonzalo.ramirez@grupokelsoft.com")
    const filtered = filterHiddenFromRanking(rows, hidden)
    const view = rankingRowsWithOwn(filtered, "gonzalo.ramirez@grupokelsoft.com")
    assert.equal(view.ownRow, null)
    assert.equal(view.ownIndex, -1)
  })
})
