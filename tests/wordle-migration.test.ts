/**
 * Migración 112 del wordle (2026-10-20).
 *
 * El schema del wordle vivía SOLO en runtime (`ensureWordleSchema`), así que no
 * quedaba en el ledger `schema_migrations`. Estos tests fijan las tres cosas que
 * hacen seguro el deploy:
 *
 * 1. `migrate()` aplica la 112 y registra la versión.
 * 2. La migración y `ensureWordleSchema` producen el MISMO esquema (si alguien
 *    cambia una y no la otra, esto falla).
 * 3. El script de rollback realmente dropea las 7 tablas.
 */
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { createClient, type Client } from "@libsql/client"

import { migrate } from "@/lib/db/migrate"
import { MIGRATIONS_DIR } from "@/lib/db/paths"
import { ensureWordleSchema } from "@/lib/wordle/store"

const WORDLE_TABLES = [
  "attempts",
  "daily_words",
  "events",
  "hints",
  "league_meta",
  "players",
  "plays",
] as const

async function tempClient(label: string): Promise<Client> {
  const file = join(tmpdir(), `wordle-mig-${label}-${process.pid}-${randomUUID().slice(0, 8)}.db`)
  return createClient({ url: `file:///${file.replace(/\\/g, "/")}` })
}

/** Esquema normalizado (el texto de sqlite_master conserva indentación). */
async function wordleSchema(client: Client): Promise<Record<string, string>> {
  const placeholders = WORDLE_TABLES.map(() => "?").join(",")
  const rs = await client.execute({
    sql: `SELECT name, sql FROM sqlite_master WHERE type='table' AND name IN (${placeholders})`,
    args: [...WORDLE_TABLES],
  })
  const out: Record<string, string> = {}
  for (const row of rs.rows) {
    out[String(row.name)] = String(row.sql ?? "").replace(/\s+/g, " ").trim()
  }
  return out
}

describe("migración 112: el schema del wordle entra al ledger", () => {
  it("migrate() aplica la 112 y crea las 7 tablas", async () => {
    const client = await tempClient("ledger")
    try {
      await migrate(client)

      const ledger = await client.execute({
        sql: "SELECT version FROM schema_migrations WHERE version = ?",
        args: ["112_wordle.sql"],
      })
      assert.equal(ledger.rows.length, 1, "112_wordle.sql debe quedar registrada")

      const schema = await wordleSchema(client)
      assert.deepEqual(Object.keys(schema).sort(), [...WORDLE_TABLES].sort())
    } finally {
      await client.close()
    }
  })

  it("la migración y ensureWordleSchema producen el mismo esquema", async () => {
    const migrated = await tempClient("migrated")
    const runtime = await tempClient("runtime")
    try {
      await migrate(migrated)
      await ensureWordleSchema(runtime)
      assert.deepEqual(await wordleSchema(runtime), await wordleSchema(migrated))
    } finally {
      await migrated.close()
      await runtime.close()
    }
  })

  it("el script de rollback dropea las 7 tablas", async () => {
    const client = await tempClient("rollback")
    try {
      await ensureWordleSchema(client)
      const down = readFileSync(
        join(process.cwd(), "lib", "db", "rollback", "112_wordle.down.sql"),
        "utf8",
      )
      await client.executeMultiple(down)
      assert.deepEqual(await wordleSchema(client), {})
    } finally {
      await client.close()
    }
  })

  it("el archivo de la migración vive en el directorio que lee el runner", () => {
    const sql = readFileSync(join(MIGRATIONS_DIR, "112_wordle.sql"), "utf8")
    for (const table of WORDLE_TABLES) {
      assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`), table)
    }
  })
})
