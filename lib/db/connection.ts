/**
 * SQLite connection singleton (async, via @libsql/client).
 *
 * Uses one client per process, guarded through `globalThis`. The first
 * initialization applies pending migrations and ensures the default
 * supervisor (gonza) exists. No demo data is ever inserted.
 *
 * - Local dev: `file:` URL over the native binding (data/tracker.db)
 * - Vercel/Turso: remote libsql:// URL (pure-JS hrana over HTTP)
 */
import { mkdirSync } from "node:fs"
import { createClient, type Client } from "@libsql/client"

import { migrate } from "./migrate"
import { backfillPeople } from "./backfill-people"
import { backfillDeliveryDaily } from "./backfill-delivery-daily"
import { backfillSheetUserTimeDays } from "./backfill-sheet-user-time"
import { backfillInitiativeDailyGapStats } from "./backfill-initiative-metrics"
import { ensureProdUsers } from "./prod-seed"
import { DB_DIR, DB_PATH } from "./paths"
import { hashPassword } from "../auth-password"

const globalForTracker = globalThis as typeof globalThis & {
  __trackerDatabase?: Promise<Client>
}

/**
 * Deadline para los HEADERS de cada request a Turso.
 *
 * undici espera 300s por headers por defecto, que es exactamente el límite de
 * una función de Vercel: si Turso acepta la conexión y no responde, la función
 * queda colgada hasta que la matan (incidente 2026-10-26). Acá cortamos a los
 * 20s y el handler falla rápido. El timer se limpia cuando llegan los headers,
 * así una respuesta larga (body grande) no se trunca.
 *
 * No se reintenta: un POST de escritura que sí llegó al server duplicaría datos.
 */
const DB_HEADERS_TIMEOUT_MS = 20_000

const dbFetch: typeof fetch = async (input, init) => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), DB_HEADERS_TIMEOUT_MS)
  try {
    return await fetch(input, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

function clientConfig(): { url: string; authToken?: string; fetch?: typeof fetch } {
  if (process.env.TURSO_DATABASE_URL) {
    return {
      url: process.env.TURSO_DATABASE_URL,
      authToken: process.env.TURSO_AUTH_TOKEN,
      fetch: dbFetch,
    }
  }
  mkdirSync(DB_DIR, { recursive: true })
  return { url: `file:${DB_PATH}` }
}


/** Default supervisor created on an empty users table (production-ready). */
const DEFAULT_USER = {
  id: "user-gonza",
  username: "gonza",
  password: "gonza",
}

/** Dedicated Project Manager account (cross-tenant, read-only views). */
const DEFAULT_PM = {
  id: "user-admin",
  username: "admin",
  password: "admin",
}

async function ensureDefaultUser(client: Client): Promise<void> {
  const result = await client.execute("SELECT COUNT(*) AS n FROM users")
  const n = Number((result.rows[0] as unknown as { n: number }).n)
  if (n !== 0) return
  const hash = hashPassword(DEFAULT_USER.password)
  await client.execute({
    sql: "INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)",
    args: [DEFAULT_USER.id, DEFAULT_USER.username, hash, new Date().toISOString()],
  })
}

/**
 * Idempotent PM seed. The PM is the first privileged cross-tenant account,
 * so it is NEVER auto-seeded in production with default credentials:
 * production must opt in with SEED_DEFAULT_PM=true and should provide a
 * real password via PM_INITIAL_PASSWORD. Dev seeds pm/pm for convenience.
 */
async function ensureDefaultPm(client: Client): Promise<void> {
  if (process.env.NODE_ENV === "production" && process.env.SEED_DEFAULT_PM !== "true") return
  const password = process.env.PM_INITIAL_PASSWORD || DEFAULT_PM.password
  if (password === DEFAULT_PM.password) {
    console.warn(
      "[tracker] PM account seeded with the DEFAULT password — set PM_INITIAL_PASSWORD (and change it after first login).",
    )
  }
  const hash = hashPassword(password)
  await client.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, 'pm', ?) ON CONFLICT (username) DO NOTHING",
    args: [DEFAULT_PM.id, DEFAULT_PM.username, hash, new Date().toISOString()],
  })
}

async function init(): Promise<Client> {
  const client = createClient(clientConfig())
  try {
    await migrate(client)
    // Global people identity: links members to people rows by normalized
    // name (idempotent; skips once the people table is converged).
    await backfillPeople(client)
    // Backfills PESADOS de agregados: NO corren en Vercel. Un cold start
    // serverless no es el lugar para un rebuild completo (límite de respuesta
    // de hrana/Turso + timeout de función): el incidente 2026-10-13 dejó el
    // sitio en 500 porque un deploy reseteó los marcadores y cada isolate nuevo
    // reintentó la lectura gigante. El worker/VPS (o local) los completa una vez
    // y escribe los marcadores COMPARTIDOS en Turso; desde entonces Vercel los
    // saltea igual — el chequeo del marcador sigue corriendo ahí y es barato.
    if (!process.env.VERCEL) {
      // Delivery daily aggregate (migration 077 is DDL only). JS fold so the key
      // normalization matches the live read path; cheap and guarded — skips once
      // the aggregate has rows, so per-test bootstraps stay fast.
      await backfillDeliveryDaily(client)
      // Uniones de planilla por día/iniciativa/usuario (migración 106): marcador
      // propio; el rebuild de plataforma ya salió en el paso anterior.
      await backfillSheetUserTimeDays(client)
      // Daily gap aggregate (migration 084 is DDL only): same JS-fold rule as
      // the live maintenance, guarded by its own completion marker.
      await backfillInitiativeDailyGapStats(client)
    }
    await ensureDefaultUser(client)
    await ensureDefaultPm(client)
    // Production-only: seeds the real team accounts (emails + initial
    // password). Runs once per seed version; never touches existing data.
    if (process.env.NODE_ENV === "production") {
      await ensureProdUsers(client)
    }
    return client
  } catch (error) {
    client.close()
    throw error
  }
}

/**
 * Shared client for the current process (async init runs exactly once).
 *
 * The rejected promise is NEVER cached: a transient Turso failure during
 * cold-start init (timeout, 429, connection limit) would otherwise poison
 * this instance — every later request would fail instantly with 500 until
 * Vercel recycles it. On failure the slot is reset so the next request
 * retries a fresh init.
 */
export function getDb(): Promise<Client> {
  if (!globalForTracker.__trackerDatabase) {
    globalForTracker.__trackerDatabase = init().catch((error) => {
      globalForTracker.__trackerDatabase = undefined
      throw error
    })
  }
  return globalForTracker.__trackerDatabase
}

export { DB_PATH }
