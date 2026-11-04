/**
 * Regression guard: the Postgres schema (lib/db/drizzle-schema.ts) must be able
 * to serve every schema shape the app actually runs on SQLite.
 *
 * WHY THIS FILE EXISTS
 * An audit proved the Postgres schema was INCOMPLETE relative to the SQLite
 * schema the app really runs on: ten tables and seven columns that live code
 * reads and writes every day were never ported, so the Supabase driver raised
 * `relation does not exist` / `column does not exist` on code paths that work
 * perfectly on SQLite. That class of bug is invisible to the rest of the suite,
 * because `npm test` runs on libsql (tests/helpers/db.ts forces a temp SQLite
 * file and DB_DRIVER is never set) — SQLite never sees the Postgres schema, and
 * Postgres is never exercised at runtime. This test is the only thing that can
 * catch the drift, so it must derive its expectations from REAL sources and
 * never from a hand-maintained list.
 *
 * HOW EXPECTATIONS ARE DERIVED (no hand-copied name lists)
 *
 * 1. SQLite truth comes from a LIVE, fully migrated database. `testDb()` runs
 *    the real boot path (migrate() + backfills) on a temp file, so
 *    `sqlite_master` / `PRAGMA table_info` reflect every table and column the
 *    app really has — including the ten tables and seven columns that exist
 *    ONLY in lib/db/migrations/*.sql. A new migration that is not ported
 *    therefore fails this test with no change to this file.
 *
 * 2. Postgres truth comes from Drizzle introspection of the module namespace
 *    (getTableName / getTableColumns / getTableConfig), not from TABLE_NAMES.
 *    Every exported pgTable is discovered automatically, so declaring a table
 *    and forgetting to list it (or listing one that was never declared) is
 *    itself an assertion failure.
 *
 * 3. CHECK-constraint domains come from the runtime enums in lib/db/schema.ts,
 *    so appending a value to TIME_OFF_TYPES without updating the Postgres CHECK
 *    fails immediately.
 *
 * NOTE ON lib/db/schema.ts: it is NOT a Drizzle sqlite-core schema — it is a
 * module of row-shape TYPES plus const enum arrays (the repo contains no
 * `drizzle-orm/sqlite-core` import at all, so getTableName/getTableColumns
 * cannot be applied to it). Its types are erased at runtime, which is exactly
 * why the migrated live database above is used as the structural oracle for
 * tables/columns, while schema.ts is used for the enums it really does export
 * at runtime.
 *
 * TABLE/SET CONVENTIONS
 * - The MIGRATION_ONLY lists below are a DELTA (tables and columns that exist
 *   only in lib/db/migrations/*.sql), not a copy of TABLE_NAMES. Each entry
 *   cites the migration that introduced it, and each citation is verified to be
 *   a real file, so the list cannot drift into fiction.
 * - Completeness of the port is enforced by the derived comparisons above, not
 *   by these lists.
 */
import assert from "node:assert/strict"
import { existsSync, readdirSync } from "node:fs"
import { before, describe, it } from "node:test"

import type { Client } from "@libsql/client"
import { getTableColumns, getTableName, is } from "drizzle-orm"
import { getTableConfig, PgTable } from "drizzle-orm/pg-core"

import * as drizzleSchema from "@/lib/db/drizzle-schema"
import { TABLE_NAMES } from "@/lib/db/drizzle-schema"
import { MIGRATIONS_DIR } from "@/lib/db/paths"
import {
  EVALUATION_AREA_IDS,
  FEEDBACK_CATEGORIES,
  GAP_JUSTIFICATION_STATUSES,
  MEMBER_STATUSES,
  NOTIFICATION_SEVERITIES,
  SUPERVISOR_VACATION_STATUSES,
  TASK_BANK_SCOPES,
  TASK_PRIORITIES,
  TASK_STATUSES,
  TIME_OFF_STATUSES,
  TIME_OFF_TYPES,
  WEEKEND_DAY_CHOICES,
} from "@/lib/db/schema"
import { testDb } from "./helpers/db"

/** Tables created only by a migration (absent from lib/db/schema.ts shapes). */
const MIGRATION_ONLY_TABLES: { table: string; migration: string }[] = [
  { table: "task_hourly_starts", migration: "075_task_hourly_starts.sql" },
  { table: "initiative_delivery_daily", migration: "077_initiative_delivery_daily.sql" },
  { table: "initiative_delivery_daily_meta", migration: "078_initiative_delivery_daily_meta.sql" },
  { table: "ingest_jobs", migration: "079_ingest_jobs.sql" },
  { table: "seguimiento_prefs", migration: "080_seguimiento_prefs.sql" },
  { table: "gap_excess_buckets", migration: "082_gap_excess_buckets.sql" },
  { table: "initiative_user_metrics", migration: "084_initiative_metrics.sql" },
  { table: "initiative_daily_gap_stats", migration: "084_initiative_metrics.sql" },
  { table: "initiative_delivery_projection", migration: "090_initiative_delivery_projection.sql" },
  { table: "initiative_delivery_projection_dirty", migration: "090_initiative_delivery_projection.sql" },
]

/** Columns added by a migration to a table that already existed. */
const MIGRATION_ONLY_COLUMNS: { table: string; column: string; migration: string }[] = [
  { table: "tasks", column: "max_gap_tolerance_seconds", migration: "081_tasks_max_gap_tolerance.sql" },
  { table: "gap_justifications", column: "anchor_kind", migration: "083_gap_justifications_excess_anchor.sql" },
  { table: "gap_justifications", column: "excess_date", migration: "083_gap_justifications_excess_anchor.sql" },
  { table: "gap_justifications", column: "excess_period", migration: "083_gap_justifications_excess_anchor.sql" },
  { table: "initiatives", column: "max_gap_tolerance_seconds", migration: "085_initiatives_config.sql" },
  { table: "initiatives", column: "archived_at", migration: "085_initiatives_config.sql" },
  { table: "tasks", column: "sheet_content_version", migration: "091_task_sheet_content_version.sql" },
]

/**
 * Index names asserted VERBATIM by other tests, so they are hard contracts:
 * renaming one silently degrades a SQLite query plan or breaks a test.
 */
const INDEX_NAME_CONTRACTS: { table: string; index: string; source: string }[] = [
  // Backs the DELETE+rebuild in lib/db/repos/task-sheets.ts.
  { table: "task_hourly_starts", index: "idx_task_hourly_starts_task_date", source: "086_task_hourly_starts_task_date.sql" },
  // Asserted by tests/analytics-deliveries-aggregate.test.ts (EXPLAIN plan).
  { table: "initiative_delivery_daily", index: "idx_initiative_delivery_daily_schema_date", source: "077_initiative_delivery_daily.sql" },
  // Asserted by tests/migrations-rework-baches.test.ts.
  { table: "gap_excess_buckets", index: "idx_gap_excess_buckets_key", source: "082_gap_excess_buckets.sql" },
  { table: "gap_excess_buckets", index: "idx_gap_excess_buckets_range", source: "082_gap_excess_buckets.sql" },
  { table: "gap_justifications", index: "idx_gap_justifications_excess_lookup", source: "083_gap_justifications_excess_anchor.sql" },
  { table: "initiative_daily_gap_stats", index: "idx_initiative_gap_stats_schema_date", source: "088_initiative_gap_stats_schema_date_index.sql" },
  { table: "initiative_delivery_projection", index: "idx_initiative_delivery_projection_schema_date", source: "090_initiative_delivery_projection.sql" },
  { table: "initiative_delivery_projection_dirty", index: "idx_initiative_delivery_projection_dirty_date", source: "090_initiative_delivery_projection.sql" },
  { table: "ingest_jobs", index: "idx_ingest_jobs_status", source: "079_ingest_jobs.sql" },
]

/**
 * Every runtime enum in lib/db/schema.ts that a Postgres CHECK must accept.
 * Superset semantics: the CHECK may deliberately be WIDER than the TS domain
 * (e.g. weekend_manual_candidates legitimately excludes 'conflict', and the
 * holidays `source` CHECK is intentional hardening), but it may never be
 * NARROWER, because a narrower CHECK rejects writes the app performs.
 */
const ENUM_CHECK_PARITY: { check: string; values: readonly string[] }[] = [
  { check: "time_off_type_check", values: TIME_OFF_TYPES },
  { check: "time_off_status_check", values: TIME_OFF_STATUSES },
  { check: "members_status_check", values: MEMBER_STATUSES },
  { check: "tasks_status_check", values: TASK_STATUSES },
  { check: "tasks_priority_check", values: TASK_PRIORITIES },
  { check: "feedback_category_check", values: FEEDBACK_CATEGORIES },
  { check: "gap_justifications_status_check", values: GAP_JUSTIFICATION_STATUSES },
  { check: "notifications_severity_check", values: NOTIFICATION_SEVERITIES },
  { check: "notifications_role_check", values: ["supervisor", "pm"] },
  { check: "tracking_evaluations_area_check", values: EVALUATION_AREA_IDS },
  { check: "vacation_requests_status_supervisor_check", values: ["pending", "approved", "rejected"] },
  { check: "vacation_requests_status_pm_check", values: ["pending", "approved", "rejected"] },
  { check: "vacation_supervisor_requests_status_check", values: SUPERVISOR_VACATION_STATUSES },
  { check: "task_goals_type_check", values: ["daily", "weekly", "monthly"] },
  { check: "task_bank_scope_check", values: TASK_BANK_SCOPES },
  { check: "weekend_poll_reactions_day_choice_check", values: WEEKEND_DAY_CHOICES },
]

/**
 * CHECKs whose Postgres domain is deliberately NARROWER than the closest
 * lib/db/schema.ts enum, because SQLite narrows it too. These are asserted for
 * EXACT parity against the SQLite DDL instead of against the TS enum.
 */
const NARROWER_BY_DESIGN: { check: string; expected: string[]; source: string }[] = [
  {
    // A manual candidate is never a 'conflict' by definition: the board
    // decides conflicts separately. lib/db/migrations/058_weekend_guaridas.sql
    // creates this table with exactly these 4 values, while the sibling
    // weekend_poll_reactions table gets all 5.
    check: "weekend_manual_candidates_day_choice_check",
    expected: ["both", "saturday", "sunday", "none"],
    source: "058_weekend_guaridas.sql",
  },
]

/** Flattens a drizzle SQL object to plain text without needing a dialect. */
function sqlText(node: unknown): string {
  if (node === null || node === undefined) return ""
  if (typeof node === "string") return node
  if (typeof node === "number" || typeof node === "boolean") return String(node)
  if (Array.isArray(node)) return node.map(sqlText).join("")
  if (typeof node === "object") {
    const o = node as Record<string, unknown>
    // A Column interpolated into the body.
    if (typeof o.name === "string" && !("queryChunks" in o) && !("value" in o)) return o.name
    // StringChunk / ParamChunk hold an array under `value`.
    if (Array.isArray(o.value)) return (o.value as unknown[]).map(sqlText).join("")
    if (Array.isArray(o.queryChunks)) return (o.queryChunks as unknown[]).map(sqlText).join("")
    if (Array.isArray(o.enumValues))
      return (o.enumValues as unknown[]).map((v) => `'${String(v)}'`).join(", ")
  }
  return ""
}

/** The quoted string literals inside an `IN (...)` list. */
function inListLiterals(body: string): string[] {
  const match = body.match(/IN\s*\(([^)]*)\)/i)
  if (!match) return []
  return [...match[1].matchAll(/'([^']*)'/g)].map((m) => m[1])
}

const pgTables = Object.values(drizzleSchema).filter((v) => is(v, PgTable))
// The key type is widened to `string` on purpose: getTableName() is typed to
// return the table's LITERAL name, so an inferred Map would reject the plain
// `string` keys this test looks up by.
const pgByName = new Map<string, PgTable>(pgTables.map((t) => [getTableName(t), t]))

/** { name -> literal SQL } for every CHECK in the Postgres schema. */
const pgChecks = new Map<string, string>()
for (const table of pgTables) {
  for (const check of getTableConfig(table).checks) {
    pgChecks.set(check.name, sqlText((check as unknown as { value: unknown }).value))
  }
}

/** Every declared index name, per table. */
function indexNamesOf(tableName: string): string[] {
  const table = pgByName.get(tableName)
  if (!table) return []
  return getTableConfig(table).indexes
    .map((i) => i.config.name)
    .filter((name): name is string => name !== undefined)
}

type SqliteColumn = { name: string; notNull: boolean; isPrimaryKey: boolean }
let sqliteTables: string[] = []
const sqliteColumns = new Map<string, Map<string, SqliteColumn>>()

before(async () => {
  const db: Client = await testDb()
  const tables = await db.execute(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
  )
  sqliteTables = tables.rows.map((r) => String((r as unknown as { name: string }).name))
  for (const table of sqliteTables) {
    const info = await db.execute(`PRAGMA table_info(${table})`)
    const cols = new Map<string, SqliteColumn>()
    for (const row of info.rows) {
      const r = row as unknown as { name: string; notnull: number; pk: number }
      cols.set(r.name, { name: r.name, notNull: r.notnull === 1, isPrimaryKey: r.pk > 0 })
    }
    sqliteColumns.set(table, cols)
  }
})

describe("drizzle-schema parity with the migrated SQLite schema", () => {
  it("derives a real SQLite oracle (guard against a vacuous test)", () => {
    // If testDb() ever stopped applying migrations, every comparison below
    // would trivially pass on an empty set. Pin a floor and the new objects.
    assert.ok(sqliteTables.length >= 70, `expected the full migrated schema, got ${sqliteTables.length} tables`)
    for (const { table } of MIGRATION_ONLY_TABLES) {
      assert.ok(sqliteTables.includes(table), `migration-only table absent from SQLite: ${table}`)
    }
  })

  it("declares every table the migrated SQLite schema has", () => {
    // `initiative_deliveries` existe SOLO en libsql: el schema Postgres lo
    // retiró a propósito y el crudo se lee de la RPC de la plataforma. La regla
    // sigue siendo estricta para el resto: cualquier otra tabla de SQLite que
    // falte en Postgres hace fallar el test.
    const LIBSQL_ONLY_TABLES = new Set(["initiative_deliveries"])
    const missing = sqliteTables.filter((t) => !pgByName.has(t) && !LIBSQL_ONLY_TABLES.has(t)).sort()
    assert.deepEqual(missing, [], `tables in SQLite but missing from lib/db/drizzle-schema.ts`)
    assert.ok(sqliteTables.length > 0)
  })

  it("declares no Postgres table that SQLite does not have", () => {
    const extra = [...pgByName.keys()].filter((t) => !sqliteTables.includes(t)).sort()
    assert.deepEqual(extra, [], `tables declared in lib/db/drizzle-schema.ts but absent from SQLite`)
  })

  it("declares every column with compatible nullability", () => {
    const missing: string[] = []
    // A Postgres column may be STRICTER than SQLite only on a PRIMARY KEY:
    // SQLite's PRAGMA table_info reports notnull=0 for PK columns even though
    // they are unique and behave as NOT NULL, while Postgres PRIMARY KEY is
    // genuinely NOT NULL. Every other tightening is a real divergence (Postgres
    // would reject a row SQLite accepts), and every loosening is one too.
    const drifted: string[] = []
    for (const table of sqliteTables) {
      const pgTable = pgByName.get(table)
      if (!pgTable) continue
      const pgCols = new Map(Object.values(getTableColumns(pgTable)).map((c) => [c.name, c]))
      for (const col of sqliteColumns.get(table)!.values()) {
        const pgCol = pgCols.get(col.name)
        if (!pgCol) {
          missing.push(`${table}.${col.name}`)
          continue
        }
        if (col.notNull && !pgCol.notNull) drifted.push(`${table}.${col.name}: SQLite NOT NULL, Postgres nullable`)
        else if (!col.notNull && pgCol.notNull && !col.isPrimaryKey)
          drifted.push(`${table}.${col.name}: SQLite nullable, Postgres NOT NULL`)
      }
    }
    assert.deepEqual(missing, [], `columns in SQLite but missing from lib/db/drizzle-schema.ts`)
    assert.deepEqual(drifted, [], `nullability divergence between SQLite and Postgres`)
  })

  it("covers every migration-only table and column, with a real migration citation", () => {
    const files = new Set(readdirSync(MIGRATIONS_DIR))
    for (const { table, migration } of [...MIGRATION_ONLY_TABLES, ...MIGRATION_ONLY_COLUMNS]) {
      assert.ok(
        existsSync(MIGRATIONS_DIR) && files.has(migration),
        `cited migration does not exist: ${migration} (for ${table})`,
      )
      assert.ok(pgByName.has(table), `migration-only table not ported to Postgres: ${table} (${migration})`)
    }
    for (const { table, column } of MIGRATION_ONLY_COLUMNS) {
      assert.ok(
        sqliteColumns.get(table)?.has(column),
        `SQLite is missing ${table}.${column}; the migration citation is wrong`,
      )
      const pgCols = new Map(Object.values(getTableColumns(pgByName.get(table)!)).map((c) => [c.name, c]))
      assert.ok(pgCols.has(column), `column not ported to Postgres: ${table}.${column}`)
    }
  })

  it("keeps the hard-contract index names verbatim", () => {
    for (const { table, index, source } of INDEX_NAME_CONTRACTS) {
      assert.ok(
        indexNamesOf(table).includes(index),
        `index ${index} missing on ${table} (source: ${source})`,
      )
    }
  })
})

describe("drizzle-schema CHECK domains", () => {
  it("accepts every TIME_OFF_TYPES value (adding a 6th type must fail here)", () => {
    const body = pgChecks.get("time_off_type_check")
    assert.ok(body, "time_off_type_check is not declared in lib/db/drizzle-schema.ts")
    const allowed = new Set(inListLiterals(body))
    const missing = TIME_OFF_TYPES.filter((t) => !allowed.has(t))
    assert.deepEqual(
      missing,
      [],
      `time_off_type_check rejects TIME_OFF_TYPES value(s); Postgres would raise a check violation`,
    )
    // Exact parity: SQLite's CHECK (073_sanction_type.sql) is exactly these
    // five values, so Postgres must not be narrower OR wider.
    assert.deepEqual([...allowed].sort(), [...TIME_OFF_TYPES].sort(), "time_off_type_check domain drift")
    assert.equal(allowed.has("sanction"), true, "time_off_type_check must accept 'sanction' (073_sanction_type.sql)")
  })

  it("never narrows a domain below the lib/db/schema.ts enum", () => {
    const failures: string[] = []
    for (const { check, values } of ENUM_CHECK_PARITY) {
      const body = pgChecks.get(check)
      if (!body) {
        failures.push(`${check}: CHECK not declared`)
        continue
      }
      const allowed = new Set(inListLiterals(body))
      for (const value of values) {
        if (!allowed.has(value)) failures.push(`${check}: rejects '${value}'`)
      }
    }
    assert.deepEqual(failures, [], `Postgres CHECK narrower than the lib/db/schema.ts enum`)
  })

  it("keeps the narrower-by-design CHECKs exactly as SQLite defines them", () => {
    for (const { check, expected, source } of NARROWER_BY_DESIGN) {
      const body = pgChecks.get(check)
      assert.ok(body, `${check} is not declared in lib/db/drizzle-schema.ts`)
      assert.deepEqual(
        inListLiterals(body).sort(),
        [...expected].sort(),
        `${check} drifted from the SQLite domain (source: ${source})`,
      )
    }
  })
})

describe("drizzle-schema TABLE_NAMES", () => {
  it("equals the set of actually-declared tables", () => {
    const declared = pgTables.map((t) => getTableName(t))
    assert.deepEqual(
      [...TABLE_NAMES].sort(),
      [...declared].sort(),
      "TABLE_NAMES drifted from the declared pgTable set",
    )
  })

  it("has no duplicates", () => {
    assert.equal(new Set(TABLE_NAMES).size, TABLE_NAMES.length, "TABLE_NAMES contains duplicates")
  })
})
