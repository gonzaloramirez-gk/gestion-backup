/**
 * Integridad de los diccionarios del wordle (pedido 2026-10-26: "verifica que
 * el diccionario de palabras en inglés esté ok").
 *
 * Los tres archivos de 5 letras se copiaron del clon: español (`league-valid-es`),
 * intentos válidos EN/ES (`valid-guesses`) y la lista inglesa (`word-list`).
 * Si un archivo se rompe, queda vacío o cambia de formato, estos tests caen.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { getValidWords, isValidGuess } from "@/lib/wordle/dictionary"

const FIVE = getValidWords(5)

describe("diccionario de 5 letras", () => {
  it("carga una cantidad razonable de palabras", () => {
    assert.ok(FIVE.size > 20000, `esperaba > 20000, hay ${FIVE.size}`)
  })

  it("todas las entradas son A-Z minúsculas de 5 letras (sin acentos ni basura)", () => {
    for (const word of FIVE) {
      assert.match(word, /^[a-z]{5}$/, `entrada inválida: ${JSON.stringify(word)}`)
    }
  })

  it("incluye palabras inglesas comunes (la lista EN está presente)", () => {
    for (const word of [
      "about",
      "check",
      "found",
      "jolly",
      "label",
      "vivid",
      "waltz",
      "xerox",
      "yield",
      "zebra",
    ]) {
      assert.ok(FIVE.has(word), `falta la palabra inglesa ${word}`)
    }
  })

  it("incluye palabras españolas comunes", () => {
    for (const word of ["perro", "queso", "fideo", "abaco", "zurdo"]) {
      assert.ok(FIVE.has(word), `falta la palabra española ${word}`)
    }
  })

  it("es insensible a mayúsculas", () => {
    assert.equal(isValidGuess("FOUND", 5), true)
    assert.equal(isValidGuess("found", 5), true)
    assert.equal(isValidGuess("Found", 5), true)
  })

  it("SHEIN no es palabra del diccionario (marca): vale solo por estar cargada en una fecha", () => {
    assert.equal(FIVE.has("shein"), false)
    assert.equal(isValidGuess("SHEIN", 5), false)
  })

  it("no acepta palabras de otra longitud ni con caracteres raros", () => {
    assert.equal(isValidGuess("casa", 5), false)
    assert.equal(isValidGuess("casas", 5), true)
    assert.equal(isValidGuess("cas1s", 5), false)
    assert.equal(isValidGuess("caña", 5), false)
  })
})

describe("diccionario de 4 y 6 letras (corpus del admin)", () => {
  it("4 letras: todas las entradas miden 4", () => {
    const four = getValidWords(4)
    assert.ok(four.size > 1000)
    for (const word of four) assert.equal([...word].length, 4, `largo inválido: ${word}`)
    assert.equal(isValidGuess("casa", 4), true)
    assert.equal(isValidGuess("perro", 4), false)
  })

  it("6 letras: todas las entradas miden 6", () => {
    const six = getValidWords(6)
    assert.ok(six.size > 10000)
    for (const word of six) assert.equal([...word].length, 6, `largo inválido: ${word}`)
    assert.equal(isValidGuess("camino", 6), true)
    assert.equal(isValidGuess("casa", 6), false)
  })
})
