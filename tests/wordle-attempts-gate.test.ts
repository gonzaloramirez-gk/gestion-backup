/**
 * Contrato que sostiene el fix de `/api/wordle/attempts` (2026-10-20).
 *
 * La ruta devuelve la solución de la partida para el DayEnd. Antes aceptaba
 * `?email=` de cualquiera y devolvía la palabra de cualquier fecha. El fix se
 * apoya en este invariante del store: la fila de `attempts` NO existe hasta
 * que el día terminó, así que leerla con la identidad de la sesión no filtra
 * nada mientras se juega.
 */
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, it } from "node:test"
import { createClient, type Client } from "@libsql/client"

import { ensureWordleSchema, getAttempt, recordAttempt, savePlay } from "@/lib/wordle/store"

const EMAIL = "probe@grupokelsoft.com"
const PLAY_DATE = "2026-10-06" // martes
const SOLUTION = "PERRO"

let client: Client

before(async () => {
  const dbFile = join(tmpdir(), `wordle-attempts-${process.pid}-${randomUUID().slice(0, 8)}.db`)
  client = createClient({ url: `file:///${dbFile.replace(/\\/g, "/")}` })
  await ensureWordleSchema(client)
  await client.execute({
    sql: "INSERT INTO daily_words (play_date, word, hint) VALUES (?, ?, ?) ON CONFLICT(play_date) DO UPDATE SET word=excluded.word",
    args: [PLAY_DATE, SOLUTION, "probe"],
  })
})

after(async () => {
  try {
    await client.close()
  } catch {
    // best-effort; --test-force-exit corta el proceso
  }
})

describe("attempts: la solución no existe mientras la partida está en curso", () => {
  it("con jugadas guardadas pero sin cierre, getAttempt sigue null", async () => {
    await savePlay(client, EMAIL, PLAY_DATE, ["GATOS"], {})
    assert.equal(await getAttempt(client, EMAIL, PLAY_DATE), null)
  })

  it("al cerrar el día la fila existe y trae la solución para el day-end", async () => {
    await recordAttempt(client, EMAIL, PLAY_DATE, 6, false, 0, false, ["GATOS"])
    const attempt = await getAttempt(client, EMAIL, PLAY_DATE)
    assert.equal(attempt?.won, 0)
    assert.equal(attempt?.solution, SOLUTION)
  })
})
