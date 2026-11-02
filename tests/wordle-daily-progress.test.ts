/**
 * Progreso diario del wordle (reporte del usuario 2026-10-29).
 *
 * Una partida abandonada de la jornada anterior —palabra de 6 letras— volvía a
 * aparecer al día siguiente, cuya palabra era de 5, y rompía el tablero.
 *
 * Reglas cubiertas:
 * - El progreso guardado (`plays`) vale sólo para la jornada vigente: al entrar
 *   un día nuevo se limpia el de las fechas anteriores (los resultados quedan
 *   en `attempts`).
 * - El progreso que se lee sólo puede tener palabras de la longitud del día.
 */
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, it } from "node:test"
import { createClient, type Client } from "@libsql/client"

import { __resetDictionaryCache, __setDictionaryForTests } from "@/lib/wordle/dictionary"
import { getDayState, submitGuess } from "@/lib/wordle/service"
import { ensureWordleSchema, getPlay, pruneStalePlays, savePlay, upsertDailyWord } from "@/lib/wordle/store"

const EMAIL = "progreso@grupokelsoft.com"
const MONDAY = "2026-10-05" // palabra de 6 letras
const TUESDAY = "2026-10-06" // palabra de 5 letras
const NOW_TUESDAY = new Date("2026-10-06T15:00:00Z") // 12:00 ART → playDate 2026-10-06

let client: Client

before(async () => {
  const dbFile = join(tmpdir(), `wordle-daily-${process.pid}-${randomUUID().slice(0, 8)}.db`)
  client = createClient({ url: `file:///${dbFile.replace(/\\/g, "/")}` })
  await ensureWordleSchema(client)
  assert.equal((await upsertDailyWord(client, MONDAY, "CAMINO", "")).ok, true)
  assert.equal((await upsertDailyWord(client, TUESDAY, "LIBRO", "")).ok, true)
  __setDictionaryForTests(5, ["LIBRO", "PERRO", "GATOS"])
  __setDictionaryForTests(6, ["CAMINO", "PALOMA"])
})

after(async () => {
  __resetDictionaryCache()
  try {
    await client.close()
  } catch {
    // best-effort; --test-force-exit corta el proceso
  }
})

describe("limpieza diaria del progreso en curso", () => {
  it("borra el de las jornadas anteriores y conserva el del día", async () => {
    await savePlay(client, EMAIL, MONDAY, ["CAMINO"], {})
    await savePlay(client, EMAIL, TUESDAY, ["PERRO"], {})

    assert.equal(await pruneStalePlays(client, TUESDAY), 1)
    assert.deepEqual(await getPlay(client, EMAIL, MONDAY), [])
    assert.deepEqual(await getPlay(client, EMAIL, TUESDAY), ["PERRO"])
  })

  it("es idempotente: sin filas viejas no borra nada", async () => {
    assert.equal(await pruneStalePlays(client, TUESDAY), 0)
    assert.deepEqual(await getPlay(client, EMAIL, TUESDAY), ["PERRO"])
  })
})

describe("el progreso leído respeta la longitud de la palabra del día", () => {
  it("ignora intentos de 6 letras cuando la palabra de hoy tiene 5", async () => {
    await client.execute("DELETE FROM plays")
    await savePlay(client, EMAIL, TUESDAY, ["CAMINO", "PALOMA"], {})

    const state = await getDayState(client, EMAIL, NOW_TUESDAY)
    assert.equal(state.wordLength, 5)
    assert.deepEqual(state.guesses, [])
    assert.deepEqual(state.tiles, [])
    assert.equal(state.attemptsUsed, 0)
  })

  it("el próximo intento arranca en la primera fila (no en la 3ª)", async () => {
    await client.execute("DELETE FROM plays")
    await savePlay(client, EMAIL, TUESDAY, ["CAMINO"], {})

    const r = await submitGuess(client, EMAIL, "PERRO", NOW_TUESDAY)
    assert.equal(r.ok, true)
    assert.equal(r.attemptsUsed, 1)
    assert.equal(r.tiles?.length, 5)
    assert.deepEqual(await getPlay(client, EMAIL, TUESDAY), ["PERRO"])
  })

  it("conserva los intentos que sí tienen la longitud vigente", async () => {
    await client.execute("DELETE FROM plays")
    await savePlay(client, EMAIL, TUESDAY, ["PERRO", "GATOS"], {})

    const state = await getDayState(client, EMAIL, NOW_TUESDAY)
    assert.deepEqual(state.guesses, ["PERRO", "GATOS"])
    assert.equal(state.tiles.length, 2)
    assert.ok(state.tiles.every((row) => row.length === 5))
    assert.equal(state.attemptsUsed, 2)
  })
})
