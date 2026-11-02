/**
 * Contrato de la capa de datos del wordle (odd/tasks/port-wordle-tracker.md, T3).
 *
 * DB aislada en archivo temporal: schema + seed y round-trip de plays, attempts,
 * hints y totales. Incluye un caso de comilla simple para confirmar que las
 * queries van PARAMETRIZADAS (no concatenadas como el `esc()` original).
 */
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, it } from "node:test"
import { createClient, type Client } from "@libsql/client"

import { addDays, isWeekend } from "@/lib/wordle/league"
import {
  claimHint,
  ensureWordleSchema,
  getAttempt,
  getDailyWordByDate,
  getPlay,
  getTotals,
  hasHint,
  readAllDailyWords,
  recordWin,
  savePlay,
  seedDailyWords,
} from "@/lib/wordle/store"

const EMAIL = "test.player@grupokelsoft.com"
const PLAY_DATE = "2026-10-05" // lunes, índice laborable 0

let client: Client

before(async () => {
  const dbFile = join(tmpdir(), `wordle-test-${process.pid}-${randomUUID().slice(0, 8)}.db`)
  client = createClient({ url: `file:///${dbFile.replace(/\\/g, "/")}` })
  await ensureWordleSchema(client)
  await seedDailyWords(client)
})

after(async () => {
  try {
    await client.close()
  } catch {
    // best-effort; --test-force-exit corta el proceso
  }
})

describe("seed de palabras diarias por índice laborable", () => {
  it("nunca siembra fines de semana", async () => {
    for (const d of ["2026-10-10", "2026-10-11", "2026-10-17", "2026-10-18"]) {
      assert.equal(await getDailyWordByDate(client, d), null, `finde ${d} debería estar vacío`)
    }
  })

  it("llena laborables contiguos desde el arranque y se agota en el N+1", async () => {
    const words = await readAllDailyWords(client)
    const n = words.length
    const laborables: string[] = []
    let cur = "2026-10-05"
    while (laborables.length < n) {
      if (!isWeekend(cur)) laborables.push(cur)
      cur = addDays(cur, 1)
    }
    for (const [i, d] of laborables.entries()) {
      const entry = await getDailyWordByDate(client, d)
      assert.ok(entry, `laborable ${i} (${d}) debería tener palabra`)
      assert.equal(entry!.word, words[i].word)
    }
    // el laborable siguiente al último sembrado queda vacío (corpus agotado).
    let next = cur
    while (isWeekend(next)) next = addDays(next, 1)
    assert.equal(await getDailyWordByDate(client, next), null)
  })

  it("readAllDailyWords viene ordenado por fecha y con palabras de 5 letras", async () => {
    const words = await readAllDailyWords(client)
    assert.ok(words.length >= 3)
    assert.match(words[0].word, /^[A-ZÑ]{5}$/)
  })
})

describe("plays: round-trip y actualización", () => {
  it("guarda y recupera los guesses", async () => {
    await savePlay(client, EMAIL, PLAY_DATE, ["SHEIN"], {})
    assert.deepEqual(await getPlay(client, EMAIL, PLAY_DATE), ["SHEIN"])
  })
  it("actualiza sin duplicar (upsert)", async () => {
    await savePlay(client, EMAIL, PLAY_DATE, ["SHEIN", "LIBRO"], {})
    assert.deepEqual(await getPlay(client, EMAIL, PLAY_DATE), ["SHEIN", "LIBRO"])
  })
  it("query parametrizada: una comilla no rompe ni inyecta", async () => {
    await savePlay(client, EMAIL, PLAY_DATE, ["O'NEIL"], {})
    const guesses = await getPlay(client, EMAIL, PLAY_DATE)
    assert.ok(guesses.includes("O'NEIL"))
  })
})

describe("attempts: victoria idempotente y anti-inyección", () => {
  it("registra la victoria con scoring", async () => {
    await recordWin(client, EMAIL, "2026-10-06", 2, 5, false, "SCOUT", ["AAAAA", "SCOUT"])
    const a = await getAttempt(client, EMAIL, "2026-10-06")
    assert.ok(a)
    assert.equal(a.attempts_used, 2)
    assert.equal(a.won, 1)
    assert.equal(a.score, 5)
    assert.equal(typeof a.score, "number") // contrato Turso: numérico, no string
    // Day-end/share: la solución (JOIN daily_words) y los guesses viajan con el intento.
    const daily = await getDailyWordByDate(client, "2026-10-06")
    assert.equal(a.solution, daily?.word ?? null)
    assert.deepEqual(a.guesses, ["AAAAA", "SCOUT"])
  })
  it("segunda victoria del mismo día no pisa (ON CONFLICT DO NOTHING)", async () => {
    await recordWin(client, EMAIL, "2026-10-06", 1, 6, false, "SCOUT", ["SCOUT"])
    const a = await getAttempt(client, EMAIL, "2026-10-06")
    assert.equal(a?.attempts_used, 2)
    assert.equal(a?.score, 5)
  })
  it("email/ intento inexistente → null", async () => {
    assert.equal(await getAttempt(client, "nadie@grupokelsoft.com", PLAY_DATE), null)
  })
  it("email con comilla no explota la query", async () => {
    assert.equal(await getAttempt(client, "x' OR '1'='1", PLAY_DATE), null)
  })
})

describe("pistas", () => {
  it("hasHint false → claim → hasHint true", async () => {
    assert.equal(await hasHint(client, EMAIL, PLAY_DATE), false)
    await claimHint(client, EMAIL, PLAY_DATE)
    assert.equal(await hasHint(client, EMAIL, PLAY_DATE), true)
  })
})

describe("totales y racha", () => {
  it("agrega total/played/wins numéricos y racha >= 0", async () => {
    const totals = await getTotals(client)
    const mine = totals.find((t) => t.email === EMAIL)
    assert.ok(mine)
    assert.equal(typeof mine.total, "number")
    assert.equal(typeof mine.played, "number")
    assert.equal(typeof mine.wins, "number")
    assert.ok(mine.played >= 1 && mine.wins >= 1)
    assert.ok(mine.total >= 5)
    assert.ok(Number.isInteger(mine.streak) && mine.streak >= 0)
  })
})
