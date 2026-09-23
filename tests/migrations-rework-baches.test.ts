/**
 * Migraciones 081–084 (rework-baches) — verificación de Fase 1.
 *
 * Sobre una DB temporal (patrón `tests/helpers/db.ts`) prueba que las cuatro
 * migraciones aditivas se aplican limpias y cumplen su contrato:
 *  - 081: la columna `max_gap_tolerance_seconds` nace y el backfill deja en
 *    cada tarea existente su `gap_threshold_seconds` (R1.2), mientras una alta
 *    nueva toma el default de DDL.
 *  - 082: tabla + único (task_id, scope_key, bucket_date, period) + rango
 *    (bucket_date, task_id).
 *  - 083: columnas de anclaje + default 'window' en filas previas + índice.
 *  - 084: ambas tablas con su PK y WITHOUT ROWID.
 *  - Idempotencia: correr migrate() dos veces no duplica el ledger ni rompe, y
 *    el boot real de la app (testDb) aplica las cuatro.
 */
import { after, describe, it } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createClient, type Client } from "@libsql/client"

import { MIGRATIONS_DIR } from "@/lib/db/paths"
import { migrate } from "@/lib/db/migrate"
import { testDb } from "./helpers/db"

const NEW_MIGRATIONS = [
  "081_tasks_max_gap_tolerance.sql",
  "082_gap_excess_buckets.sql",
  "083_gap_justifications_excess_anchor.sql",
  "084_initiative_metrics.sql",
]

const TASK_INSERT = `INSERT INTO tasks (
  id, created_by, title, description, priority, status, due_date, completed_at,
  sheet_url, last_synced_at, last_sync_error, gap_threshold_seconds, created_at
) VALUES (?, ?, ?, NULL, 'medium', 'queued', NULL, NULL, NULL, NULL, NULL, ?, ?)`

const openClients: Client[] = []

/** Fresh temp-file client with NO migrations applied. */
function rawTempDb(): Client {
  const file = join(tmpdir(), `tracker-mig-${process.pid}-${randomUUID().slice(0, 8)}.db`)
  const client = createClient({ url: `file:///${file.replace(/\\/g, "/")}` })
  openClients.push(client)
  return client
}

function sortedMigrations(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b))
}

/** Replays the given files in order, exactly like the runner does. */
async function applyFiles(client: Client, files: string[]): Promise<void> {
  for (const file of files) {
    await client.executeMultiple(readFileSync(join(MIGRATIONS_DIR, file), "utf8"))
  }
}

/** All migration files up to and including `maxVersion` (e.g. 80). */
function filesUpTo(maxVersion: number): string[] {
  return sortedMigrations().filter((name) => Number(name.slice(0, 3)) <= maxVersion)
}

async function seedAuthor(client: Client): Promise<void> {
  await client.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', NULL, ?)",
    args: ["user-mig", "mig", "hash", new Date().toISOString()],
  })
}

async function tableColumns(client: Client, table: string): Promise<string[]> {
  const res = await client.execute(`PRAGMA table_info(${table})`)
  return res.rows.map((row) => String((row as unknown as { name: string }).name))
}

async function indexNames(client: Client, table: string): Promise<string[]> {
  const res = await client.execute(`PRAGMA index_list(${table})`)
  return res.rows.map((row) => String((row as unknown as { name: string }).name))
}

async function tableSql(client: Client, table: string): Promise<string> {
  const res = await client.execute({
    sql: "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
    args: [table],
  })
  return res.rows.length === 0 ? "" : String((res.rows[0] as unknown as { sql: string }).sql)
}

after(async () => {
  for (const client of openClients) {
    try {
      client.close()
    } catch {
      // Best-effort teardown; a stale handle is released at process exit.
    }
  }
})

describe("migraciones 081–084 (rework-baches)", () => {
  it("081: el backfill preserva el gap_threshold_seconds existente (R1.2)", async () => {
    const client = rawTempDb()
    await applyFiles(client, filesUpTo(80))
    await seedAuthor(client)
    await client.execute({
      sql: TASK_INSERT,
      args: ["task-old", "user-mig", "old", 300, new Date().toISOString()],
    })

    await applyFiles(client, ["081_tasks_max_gap_tolerance.sql"])

    const old = await client.execute({
      sql: "SELECT gap_threshold_seconds AS g, max_gap_tolerance_seconds AS t FROM tasks WHERE id = ?",
      args: ["task-old"],
    })
    assert.equal(Number((old.rows[0] as unknown as { t: number }).t), 300, "existing task keeps its value")
    assert.equal(Number((old.rows[0] as unknown as { g: number }).g), 300, "legacy threshold untouched")

    // A task created after the migration takes the DDL default (backstop).
    await client.execute({
      sql: TASK_INSERT,
      args: ["task-new", "user-mig", "new", 120, new Date().toISOString()],
    })
    const fresh = await client.execute({
      sql: "SELECT max_gap_tolerance_seconds AS t FROM tasks WHERE id = ?",
      args: ["task-new"],
    })
    assert.equal(Number((fresh.rows[0] as unknown as { t: number }).t), 120, "new task uses the 120s default")
  })

  it("082: tabla, único por tupla y índice de rango", async () => {
    const client = rawTempDb()
    await migrate(client)

    const cols = await tableColumns(client, "gap_excess_buckets")
    for (const col of [
      "id",
      "scope_key",
      "task_id",
      "bucket_date",
      "period",
      "excess_seconds",
      "cap_seconds",
      "computed_at",
    ]) {
      assert.ok(cols.includes(col), `gap_excess_buckets.${col} missing`)
    }

    const indexes = await indexNames(client, "gap_excess_buckets")
    assert.ok(indexes.includes("idx_gap_excess_buckets_key"), "unique tuple index missing")
    assert.ok(indexes.includes("idx_gap_excess_buckets_range"), "range index missing")

    const insert = {
      sql: "INSERT INTO gap_excess_buckets (id, scope_key, task_id, bucket_date, period, excess_seconds, computed_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      args: ["b1", "member:m1", "task-a", "2026-09-23", "morning", 600, new Date().toISOString()],
    }
    await client.execute(insert)
    // Same tuple with a different id must be rejected by the unique index.
    await assert.rejects(
      client.execute({ ...insert, args: ["b2", "member:m1", "task-a", "2026-09-23", "morning", 120, new Date().toISOString()] }),
    )
  })

  it("083: columnas de anclaje, default 'window' en filas previas e índice", async () => {
    const client = rawTempDb()
    await applyFiles(client, filesUpTo(82))
    await client.execute({
      sql: `INSERT INTO gap_justifications (
        id, task_id, member_id, gap_date, window_from, window_to, minutes, motive,
        link, author_user_id, status, created_at, voided_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'active', ?, NULL)`,
      args: ["j-old", "task-a", "member-m1", "2026-09-08", "10:14", "10:30", 16, "motivo", "user-mig", new Date().toISOString()],
    })

    await applyFiles(client, ["083_gap_justifications_excess_anchor.sql"])

    const cols = await tableColumns(client, "gap_justifications")
    assert.ok(cols.includes("anchor_kind"), "anchor_kind missing")
    assert.ok(cols.includes("excess_date"), "excess_date missing")
    assert.ok(cols.includes("excess_period"), "excess_period missing")

    const indexes = await indexNames(client, "gap_justifications")
    assert.ok(indexes.includes("idx_gap_justifications_excess_lookup"), "excess lookup index missing")

    const row = await client.execute({
      sql: "SELECT anchor_kind, excess_date, excess_period FROM gap_justifications WHERE id = ?",
      args: ["j-old"],
    })
    assert.equal(String((row.rows[0] as unknown as { anchor_kind: string }).anchor_kind), "window")
    assert.equal((row.rows[0] as unknown as { excess_date: string | null }).excess_date, null)
    assert.equal((row.rows[0] as unknown as { excess_period: string | null }).excess_period, null)
  })

  it("084: métricas por iniciativa/usuario y agregado diario, WITHOUT ROWID", async () => {
    const client = rawTempDb()
    await migrate(client)

    const metricsCols = await tableColumns(client, "initiative_user_metrics")
    for (const col of [
      "initiative_id",
      "user_key",
      "source",
      "tasks_done",
      "sum_task_seconds",
      "avg_task_seconds",
      "bache_seconds",
      "bache_days",
      "avg_bache_seconds",
      "computed_at",
    ]) {
      assert.ok(metricsCols.includes(col), `initiative_user_metrics.${col} missing`)
    }

    const gapCols = await tableColumns(client, "initiative_daily_gap_stats")
    for (const col of ["art_date", "schema_id", "rpc_username", "bache_seconds", "bache_count", "computed_at"]) {
      assert.ok(gapCols.includes(col), `initiative_daily_gap_stats.${col} missing`)
    }

    assert.match(await tableSql(client, "initiative_user_metrics"), /WITHOUT ROWID/i)
    assert.match(await tableSql(client, "initiative_daily_gap_stats"), /WITHOUT ROWID/i)
  })

  it("migrate() es idempotente y el ledger registra 081–084 una sola vez", async () => {
    const client = rawTempDb()
    await migrate(client)
    await migrate(client) // second run must be a no-op, not an error

    const ledger = await client.execute("SELECT version FROM schema_migrations")
    const versions = ledger.rows.map((row) => String((row as unknown as { version: string }).version))
    for (const migration of NEW_MIGRATIONS) {
      assert.ok(versions.includes(migration), `${migration} not recorded in the ledger`)
    }
    assert.equal(versions.length, new Set(versions).size, "ledger has duplicate versions")
  })

  it("el boot real de la app (testDb) aplica 081–084", async () => {
    const db = await testDb()
    assert.ok((await tableColumns(db, "tasks")).includes("max_gap_tolerance_seconds"))
    assert.ok((await tableSql(db, "gap_excess_buckets")).length > 0)
    assert.ok((await tableSql(db, "initiative_user_metrics")).length > 0)
    assert.ok((await tableSql(db, "initiative_daily_gap_stats")).length > 0)
  })
})
