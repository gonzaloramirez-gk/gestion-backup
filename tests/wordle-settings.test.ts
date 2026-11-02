/**
 * Reglas personalizables de la liga (pedido del usuario 2026-10-16).
 *
 * Cubre: scoring proporcional (4/5→6 intentos, 6→8), patrón/formato por
 * longitud, settings persistidos en `league_meta`, re-siembra sin corpus
 * (missing_words) y una partida REAL en 4 y en 6 letras con corte por regla.
 */
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, it } from "node:test"
import { createClient, type Client } from "@libsql/client"

import { isValidWordFormat, rankingRowsWithOwn, scoreForAttempts, wordPattern } from "@/lib/wordle/league"
import { __resetDictionaryCache, __setDictionaryForTests, getValidWords, isValidGuess } from "@/lib/wordle/dictionary"
import { getDayState, submitGuess } from "@/lib/wordle/service"
import {
  claimHint,
  defaultGuessesFor,
  deleteDayPlays,
  ensureWordleSchema,
  getAttempt,
  getDailyWordByDate,
  getLeagueSettings,
  getPlay,
  hasHint,
  listUpcomingDailyWords,
  reseedUpcomingDailyWords,
  savePlay,
  setLeagueSettings,
  upsertDailyWord,
} from "@/lib/wordle/store"

const EMAIL = "settings.player@grupokelsoft.com"
const MONDAY = "2026-10-05"
const TUESDAY = "2026-10-06"
const NOW_MONDAY = new Date("2026-10-05T15:00:00Z") // 12:00 ART → playDate 2026-10-05
const NOW_TUESDAY = new Date("2026-10-06T15:00:00Z")

let client: Client

before(async () => {
  const dbFile = join(tmpdir(), `wordle-settings-test-${process.pid}-${randomUUID().slice(0, 8)}.db`)
  client = createClient({ url: `file:///${dbFile.replace(/\\/g, "/")}` })
  await ensureWordleSchema(client)
})

after(async () => {
  __resetDictionaryCache()
  try {
    await client.close()
  } catch {
    // best-effort; --test-force-exit corta el proceso
  }
})

describe("scoring proporcional y patrones por longitud", () => {
  it("default 6 intentos: 1º=6 … 6º=1, fallar=0, pista=1", () => {
    assert.equal(scoreForAttempts(1, true), 6)
    assert.equal(scoreForAttempts(6, true), 1)
    assert.equal(scoreForAttempts(7, true), 0)
    assert.equal(scoreForAttempts(1, false), 0)
    assert.equal(scoreForAttempts(1, true, true), 1)
  })

  it("8 intentos (modo 6 letras): 1º=8 … 8º=1", () => {
    assert.equal(scoreForAttempts(1, true, false, 8), 8)
    assert.equal(scoreForAttempts(8, true, false, 8), 1)
    assert.equal(scoreForAttempts(9, true, false, 8), 0)
  })

  it("patrón y formato por longitud", () => {
    assert.ok(wordPattern(4).test("CASA"))
    assert.ok(!wordPattern(4).test("CASAS"))
    assert.ok(wordPattern(6).test("CAMINO"))
    assert.ok(isValidWordFormat("CASA", 4))
    assert.ok(!isValidWordFormat("CASA", 5))
    assert.ok(isValidWordFormat("CASAS"))
  })

  it("default de intentos por longitud", () => {
    assert.equal(defaultGuessesFor(4), 6)
    assert.equal(defaultGuessesFor(5), 6)
    assert.equal(defaultGuessesFor(6), 8)
  })
})

describe("settings de la liga (league_meta)", () => {
  it("sin fila → default 5/6; round-trip de set/get", async () => {
    assert.deepEqual(await getLeagueSettings(client), { wordLength: 5, guesses: 6 })
    await setLeagueSettings(client, { wordLength: 4, guesses: 6 })
    assert.deepEqual(await getLeagueSettings(client), { wordLength: 4, guesses: 6 })
    await setLeagueSettings(client, { wordLength: 6, guesses: 8 })
    assert.deepEqual(await getLeagueSettings(client), { wordLength: 6, guesses: 8 })
  })

  it("re-siembra con el corpus REAL de 4 letras (palabras_4.json) y deja solo palabras jugables", async () => {
    const res = await reseedUpcomingDailyWords(client, 4, TUESDAY)
    assert.equal(res.ok, true)
    assert.ok(res.seeded > 1000, `corpus de 4 letras sembrado (${res.seeded})`)
    const seeded = await getDailyWordByDate(client, TUESDAY)
    assert.ok(seeded, "el primer laborable desde Tuesday queda con palabra")
    assert.match(seeded.word, /^[A-ZÑ]{4}$/) // sin acentos: jugable en el tablero
    const upcoming = await listUpcomingDailyWords(client, TUESDAY, 3)
    assert.equal(upcoming.length, 3)
    assert.equal(upcoming[0].playDate, TUESDAY)
    assert.ok(upcoming.every((row) => /^[A-ZÑ]{4}$/.test(row.word)))
  })

  it("sin corpus de esa longitud → missing_words (no toca nada)", async () => {
    const res = await reseedUpcomingDailyWords(client, 7, TUESDAY)
    assert.equal(res.ok, false)
    assert.equal(res.error, "missing_words")
    assert.equal(res.seeded, 0)
  })
})

describe("diccionario por longitud (override de tests)", () => {
  it("isValidGuess usa el set de la longitud pedida", () => {
    __setDictionaryForTests(4, ["CASA", "PATO"])
    assert.ok(isValidGuess("casa", 4))
    assert.ok(!isValidGuess("perro", 4))
    assert.ok(getValidWords(4).has("pato"))
    __resetDictionaryCache()
  })
})

describe("partida real en 4 letras con reglas nuevas", () => {
  it("gana al primer intento y puntúa con la escala de la longitud vigente", async () => {
    __setDictionaryForTests(4, ["CASA", "PATO", "LUNA", "MESA", "ROPA", "GATO"])
    await setLeagueSettings(client, { wordLength: 4, guesses: 6 })
    const up = await upsertDailyWord(client, MONDAY, "CASA", "la del hogar")
    assert.equal(up.ok, true)

    const state = await getDayState(client, EMAIL, NOW_MONDAY)
    assert.equal(state.status, "ok")
    assert.equal(state.wordLength, 4)
    assert.equal(state.guessesAllowed, 6)

    const r = await submitGuess(client, EMAIL, "CASA", NOW_MONDAY)
    assert.equal(r.ok, true)
    assert.equal(r.status, "WIN")
    assert.equal(r.score, 6) // 1º intento en 4 letras = 6 pts (mismo que 5 letras)
  })
})

describe("palabra manual de cualquier longitud: la jornada se adapta", () => {
  it("con la liga en 5, una palabra de 4 se acepta y esa jornada juega en 4", async () => {
    const WEDNESDAY = "2026-10-07"
    const NOW_WED = new Date("2026-10-07T15:00:00Z")
    __setDictionaryForTests(4, ["MESA", "PATO"])
    await setLeagueSettings(client, { wordLength: 5, guesses: 6 })
    const up = await upsertDailyWord(client, WEDNESDAY, "MESA", "manual")
    assert.equal(up.ok, true, "la palabra de 4 letras se acepta aunque la liga esté en 5")
    const state = await getDayState(client, EMAIL, NOW_WED)
    assert.equal(state.wordLength, 4)
    assert.equal(state.guessesAllowed, 6) // default de 4 letras
    const r = await submitGuess(client, EMAIL, "MESA", NOW_WED)
    assert.equal(r.status, "WIN")
    assert.equal(r.score, 6)
  })

  it("con la liga en 5, una palabra de 6 trae 8 intentos y scoring proporcional (1º=8)", async () => {
    const THURSDAY = "2026-10-08"
    const NOW_THU = new Date("2026-10-08T15:00:00Z")
    __setDictionaryForTests(6, ["CAMINO", "PALOMA"])
    const up = await upsertDailyWord(client, THURSDAY, "CAMINO", "")
    assert.equal(up.ok, true)
    const state = await getDayState(client, EMAIL, NOW_THU)
    assert.equal(state.wordLength, 6)
    assert.equal(state.guessesAllowed, 8)
    const r = await submitGuess(client, EMAIL, "CAMINO", NOW_THU)
    assert.equal(r.status, "WIN")
    assert.equal(r.score, 8)
  })

  it("rechaza longitudes que no son 4/5/6", async () => {
    assert.equal((await upsertDailyWord(client, "2026-10-07", "SOL", "")).error, "bad_word")
    assert.equal((await upsertDailyWord(client, "2026-10-07", "VENTANAS", "")).error, "bad_word")
    assert.equal((await upsertDailyWord(client, "2026-10-07", "CA5A", "")).error, "bad_word")
  })
})

describe("partida real en 6 letras: corte a 8 intentos (no a 6)", () => {
  it("a los 6 fallos sigue en juego; recién el 8º cierra LOSE con la solución", async () => {
    const wrongs = ["PALOMA", "ZAPATO", "TIJERA", "CABEZA", "CUADRO", "PUERTA", "BARRIL", "SILLON"]
    __setDictionaryForTests(6, ["CAMINO", ...wrongs])
    await setLeagueSettings(client, { wordLength: 6, guesses: 8 })
    const up = await upsertDailyWord(client, TUESDAY, "CAMINO", "")
    assert.equal(up.ok, true)

    for (let i = 0; i < wrongs.length; i++) {
      const r = await submitGuess(client, EMAIL, wrongs[i], NOW_TUESDAY)
      assert.equal(r.ok, true, `guess ${i + 1} aceptado`)
      if (i < wrongs.length - 1) {
        assert.equal(r.status, "IN_PROGRESS", `falta ${i + 2}/8: sigue en juego (corte viejo habría cerrado en 6)`)
      } else {
        assert.equal(r.status, "LOSE")
        assert.equal(r.score, 0)
        assert.equal(r.solution, "CAMINO")
      }
    }
  })
})

describe("la palabra del día siempre es un intento válido (aunque no esté en el diccionario)", () => {
  it("acepta la solución elegida por el admin y rechaza otras que no estén", async () => {
    const FRIDAY = "2026-10-09"
    const NOW_FRI = new Date("2026-10-09T15:00:00Z")
    __setDictionaryForTests(6, ["CAMINO"]) // AMAZON NO está en el diccionario
    await setLeagueSettings(client, { wordLength: 6, guesses: 8 })
    const up = await upsertDailyWord(client, FRIDAY, "AMAZON", "la selva")
    assert.equal(up.ok, true)

    const bad = await submitGuess(client, EMAIL, "PALOMA", NOW_FRI)
    assert.equal(bad.ok, false)
    assert.equal(bad.reason, "invalid_word")

    const win = await submitGuess(client, EMAIL, "AMAZON", NOW_FRI)
    assert.equal(win.ok, true)
    assert.equal(win.status, "WIN")
    assert.equal(win.score, 8) // 1º intento de 8
  })
})

describe("ranking Top 10 + fila propia (90+ jugadores)", () => {
  it("muestra el top 10 y agrega la fila propia solo si quedó afuera", () => {
    const rows = Array.from({ length: 90 }, (_, i) => ({ email: `u${i + 1}@x.com` }))
    const fuera = rankingRowsWithOwn(rows, "u57@x.com")
    assert.equal(fuera.top.length, 10)
    assert.equal(fuera.ownIndex, 56)
    assert.deepEqual(fuera.ownRow, { email: "u57@x.com" })
    const dentro = rankingRowsWithOwn(rows, "u3@x.com")
    assert.equal(dentro.ownRow, null)
    assert.equal(dentro.ownIndex, 2)
    assert.equal(rankingRowsWithOwn(rows.slice(0, 5), "nadie@x.com").ownRow, null)
  })
})

describe("reset de los jugados del día (zona de producción)", () => {
  it("borra attempts + plays + hints de la fecha y devuelve el conteo", async () => {
    const THURSDAY = "2026-10-08"
    assert.ok(await getAttempt(client, EMAIL, THURSDAY), "hay un intento jugado ese día")
    await savePlay(client, EMAIL, THURSDAY, ["CAMINO"], {})
    await claimHint(client, EMAIL, THURSDAY)

    const res = await deleteDayPlays(client, THURSDAY)
    assert.ok(res.attempts >= 1)
    assert.ok(res.plays >= 1)
    assert.ok(res.hints >= 1)

    assert.equal(await getAttempt(client, EMAIL, THURSDAY), null)
    assert.deepEqual(await getPlay(client, EMAIL, THURSDAY), [])
    assert.equal(await hasHint(client, EMAIL, THURSDAY), false)
  })
})
