/**
 * Wordle — conexión a la base compartida.
 *
 * El juego persiste en la MISMA base que el tracker, con sus propias tablas
 * (`daily_words`, `plays`, `attempts`, `hints`, `events`, `players`,
 * `league_meta`). Con `DB_DRIVER=libsql` eso es el cliente libsql del tracker;
 * con `DB_DRIVER=supabase` es el ORM compartido y este módulo devuelve `null`
 * (nadie abre una conexión a Turso que no se va a usar).
 *
 * El schema vive en la migración 112 (`lib/db/migrations/112_wordle.sql`) para
 * libsql y en `lib/db/drizzle-schema.ts` (migración generada) para Postgres.
 * `ensureWordleSchema` sigue siendo la red de seguridad idempotente del camino
 * libsql (tests y cold start con un ledger viejo).
 */
import type { Client } from "@libsql/client"

import {
  getWordleLibsqlClient,
  pruneStalePlays,
  seedDailyWords,
} from "@/lib/db/repos/wordle-switch"
import { getPlayDate } from "./league"
import { ensureWordleSchema } from "./store"

const globalForWordle = globalThis as typeof globalThis & {
  __wordleSchemaInit?: Promise<void>
  /** Jornada cuyo progreso en curso ya se limpió en este proceso. */
  __wordlePrunedPlayDate?: string
}

/**
 * Cliente libsql compartido (el del tracker) con schema + seed del wordle ya
 * aplicado, o `null` cuando el driver es Supabase.
 */
export async function getWordleDb(): Promise<Client | null> {
  const client = await getWordleLibsqlClient()
  if (!globalForWordle.__wordleSchemaInit) {
    globalForWordle.__wordleSchemaInit = (async () => {
      try {
        // En Vercel el schema lo garantiza la migración 112 (corre en
        // migrate() antes que esto). Evitamos 7 DDL por cold start: con un
        // pico de usuarios, decenas de isolates ejecutándolas a la vez
        // saturan la única conexión de escritura de SQLite.
        if (client && !process.env.VERCEL) await ensureWordleSchema(client)
        // El seed corre en los DOS drivers: en Postgres las tablas las crea la
        // migración de Drizzle, pero el calendario de palabras hay que poblarlo.
        await seedDailyWords(client)
      } catch (error) {
        globalForWordle.__wordleSchemaInit = undefined
        throw error
      }
    })()
  }
  await globalForWordle.__wordleSchemaInit

  // Limpieza diaria: al cambiar la jornada se borra el progreso en curso de las
  // fechas anteriores (los resultados viven en `attempts` y no se tocan). Sin
  // esto, una partida abandonada de ayer —por ejemplo de 6 letras— reaparecería
  // hoy, con palabra de 5, y rompía el tablero. Una vez por jornada y proceso.
  const playDate = getPlayDate()
  if (globalForWordle.__wordlePrunedPlayDate !== playDate) {
    try {
      await pruneStalePlays(client, playDate)
      globalForWordle.__wordlePrunedPlayDate = playDate
    } catch {
      // No bloquea el juego: `guessesForLength` del service sigue filtrando
      // lo que no corresponde a la palabra del día.
    }
  }

  return client
}

/** Compat (tests): no-op; el init está guardado en el singleton del tracker. */
export async function resetWordleDb(): Promise<void> {
  globalForWordle.__wordleSchemaInit = undefined
  globalForWordle.__wordlePrunedPlayDate = undefined
}
