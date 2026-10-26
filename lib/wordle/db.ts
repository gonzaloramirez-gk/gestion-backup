/**
 * Wordle — conexión a la base de datos compartida.
 *
 * Antes vivía en `file:data/wordle.db` (DB separada). Ahora el juego persiste en
 * la misma DB que el tracker (un solo `Tracker-Interno` DB), usando sus propias
 * tablas (`daily_words`, `plays`, `attempts`, `hints`, `events`, `players`,
 * `league_meta`). Así evitamos una segunda conexión y cualquier problema de
 * cwd/path del archivo relativos en la runtime de Next.
 *
 * `ensureWordleSchema` + `seedDailyWords` corren una sola vez por proceso
 * (guarded with `globalThis`), sobre el cliente del tracker, y son idempotentes.
 * El schema vive en la migración 112 (`lib/db/migrations/112_wordle.sql`); el
 * `ensureWordleSchema` de acá es la red de seguridad idempotente.
 */
import { getDb } from "@/lib/db/connection"
import { ensureWordleSchema, seedDailyWords } from "./store"

const globalForWordle = globalThis as typeof globalThis & {
  __wordleSchemaInit?: Promise<void>
}

/** Cliente compartido (el del tracker) con schema + seed del wordle ya aplicado. */
export async function getWordleDb(): Promise<Awaited<ReturnType<typeof getDb>>> {
  const client = await getDb()
  if (!globalForWordle.__wordleSchemaInit) {
    globalForWordle.__wordleSchemaInit = (async () => {
      try {
        // En Vercel el schema lo garantiza la migración 112 (corre en
        // migrate() antes que esto). Evitamos 7 DDL por cold start: con un
        // pico de usuarios, decenas de isolates ejecutándolas a la vez
        // saturan la única conexión de escritura de SQLite.
        if (!process.env.VERCEL) await ensureWordleSchema(client)
        await seedDailyWords(client)
      } catch (error) {
        globalForWordle.__wordleSchemaInit = undefined
        throw error
      }
    })()
  }
  await globalForWordle.__wordleSchemaInit
  return client
}

/** Compat (tests): no-op; el init está guardado en el singleton del tracker. */
export async function resetWordleDb(): Promise<void> {
  globalForWordle.__wordleSchemaInit = undefined
}