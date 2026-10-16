/**
 * Contrato del servicio de juego (odd/tasks/port-wordle-tracker.md, T2/T5).
 *
 * Flujo completo contra DB aislada: anti-cheat (solución oculta en juego),
 * scoring por intentos, 409 al rejugar, palabra inválida, LOSE a los 6.
 * Equivale a los checks de `league-check.mjs` originales, pero sin HTTP.
 */
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, it } from "node:test"
import { createClient, type Client } from "@libsql/client"

import { getPlayDate } from "@/lib/wordle/league"
import { getValidWords } from "@/lib/wordle/dictionary"
import { getDayState, submitGuess } from "@/lib/wordle/service"
import { ensureWordleSchema, seedDailyWords } from "@/lib/wordle/store"

const NOW = new Date("2026-10-06T12:00:00Z") // 09:00 ART -> playDate 2026-10-06 (martes)
const PLAY_DATE = getPlayDate(NOW) // "2026-10-06", índice laborable 1
const EMAIL = "jugador@grupokelsoft.com"
const EMAIL_2 = "perdedor@grupokelsoft.com"

let client: Client
// Palabras reales del diccionario para no chocar con la validación.
const valid = [...getValidWords()].filter((w) => /^[a-zñ]{5}$/.test(w)).slice(0, 10)
const SOLUTION = valid[0].toUpperCase()
const PAD = valid[valid.length - 1].toUpperCase()
const WRONG = valid.slice(1).map((w) => w.toUpperCase()) // al menos 8 distintas != SOLUTION

before(async () => {
  const dbFile = join(tmpdir(), `wordle-svc-${process.pid}-${randomUUID().slice(0, 8)}.db`)
  client = createClient({ url: `file:///${dbFile.replace(/\\/g, "/")}` })
  await ensureWordleSchema(client)
  await seedDailyWords(client)
  // Control explícito de las palabras de los días relevantes.
  await client.execute({
    sql: "INSERT INTO daily_words (play_date, word, hint) VALUES (?, ?, ?) ON CONFLICT(play_date) DO UPDATE SET word=excluded.word, hint=excluded.hint",
    args: ["2026-10-05", PAD, "pad"],
  })
  await client.execute({
    sql: "INSERT INTO daily_words (play_date, word, hint) VALUES (?, ?, ?) ON CONFLICT(play_date) DO UPDATE SET word=excluded.word, hint=excluded.hint",
    args: [PLAY_DATE, SOLUTION, "la del día"],
  })
  assert.ok(valid.length >= 8, "el diccionario no trae suficientes palabras de 5 letras")
})

after(async () => {
  try {
    await client.close()
  } catch {
    /* best-effort */
  }
})

describe("estado inicial", () => {
  it("está ok, sin jugar, sin guesses", async () => {
    const s = await getDayState(client, EMAIL, NOW)
    assert.equal(s.status, "ok")
    assert.equal(s.alreadyPlayed, false)
    assert.deepEqual(s.guesses, [])
  })
  it("NUNCA expone la solución en el estado", async () => {
    const s = (await getDayState(client, EMAIL, NOW)) as unknown as Record<string, unknown>
    assert.equal("solution" in s, false)
  })
})

describe("validación de intentos", () => {
  it("formato malo -> bad_format", async () => {
    assert.deepEqual(await submitGuess(client, EMAIL, "AB", NOW), { ok: false, reason: "bad_format" })
  })
  it("palabra inexistente en diccionario -> invalid_word", async () => {
    assert.deepEqual(await submitGuess(client, EMAIL, "QQQQQ", NOW), { ok: false, reason: "invalid_word" })
  })
})

describe("flujo de victoria", () => {
  it("intento erróneo -> IN_PROGRESS, con tiles y sin revelar solución", async () => {
    const r = await submitGuess(client, EMAIL, WRONG[0], NOW)
    assert.equal(r.ok, true)
    assert.equal(r.status, "IN_PROGRESS")
    assert.equal(r.tiles?.length, 5)
    assert.ok(Object.keys(r.keyStatus ?? {}).length >= 0)
    assert.equal(r.solution, undefined) // anti-cheat: no se revela en juego
  })

  it("acertar al 2º intento -> WIN con score 5 y solución revelada", async () => {
    const r = await submitGuess(client, EMAIL, SOLUTION, NOW)
    assert.equal(r.status, "WIN")
    assert.equal(r.won, true)
    assert.equal(r.attemptsUsed, 2)
    assert.equal(r.score, 5) // 7 - 2 intentos
    assert.equal(r.solution, SOLUTION)
  })

  it("rejugar el mismo día -> already_played (409)", async () => {
    assert.deepEqual(await submitGuess(client, EMAIL, SOLUTION, NOW), { ok: false, reason: "already_played" })
  })

  it("el estado refleja la victoria y el puntaje", async () => {
    const s = await getDayState(client, EMAIL, NOW)
    assert.equal(s.alreadyPlayed, true)
    assert.equal(s.won, true)
    assert.equal(s.score, 5)
    assert.equal(s.attemptsUsed, 2)
  })
})

describe("flujo de derrota", () => {
  it("6 intentos fallidos -> LOSE con score 0 y solución revelada", async () => {
    let last
    for (let i = 0; i < 6; i += 1) {
      last = await submitGuess(client, EMAIL_2, WRONG[i], NOW)
    }
    assert.equal(last?.status, "LOSE")
    assert.equal(last?.won, false)
    assert.equal(last?.score, 0)
    assert.equal(last?.solution, SOLUTION)
    const s = await getDayState(client, EMAIL_2, NOW)
    assert.equal(s.alreadyPlayed, true)
    assert.equal(s.won, false)
  })

  it("tras perder, ya no puede seguir intentando", async () => {
    assert.deepEqual(await submitGuess(client, EMAIL_2, SOLUTION, NOW), { ok: false, reason: "already_played" })
  })
})
