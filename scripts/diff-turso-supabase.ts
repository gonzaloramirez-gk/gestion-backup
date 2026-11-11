/**
 * Diff READ-ONLY entre el Turso viejo (source) y Supabase (target) para el
 * rango sábado 2026-11-07 a martes 2026-11-10, inclusive.
 *
 * No escribe nada. Para cada tabla:
 *   - toma las filas del source con alguna columna de fecha/hora en el rango
 *     (o todas si la tabla no tiene fechas);
 *   - las busca en el target por PK;
 *   - reporta source-only, target-only y changed (misma PK, contenido distinto),
 *     y si el source o el target tiene el timestamp más nuevo.
 *
 * Las tablas de planillas y Wordle quedan afuera: se manejan aparte con
 * copy-sheet-task.ts y sync-wordle-delta.ts.
 */
import { createClient } from "@libsql/client"
import { sql } from "drizzle-orm"
import { readFileSync } from "node:fs"

import { getDrizzleDb, closeDrizzle } from "../lib/db/drizzle"
import { TRACKER_SCHEMA_SQL } from "../lib/db/env"
import { TABLE_NAMES } from "../lib/db/drizzle-schema"

type Json = Record<string, unknown>

const RANGE_FROM = "2026-11-07"
const RANGE_TO = "2026-11-10"

const SKIP = new Set([
  "ingest_jobs",
  "initiative_deliveries",
  "task_recompute_queue",
  "events",
  "sync_state",
  "schema_migrations",
  "seed_runs",
  "initiative_daily_gap_stats",
  "initiative_delivery_projection", // 196 MB; se copia aparte con el migrate
  "initiative_user_metrics", // se recalcula desde initiative_delivery_daily
  "task_sheet_rows",
  "task_sheet_derived",
  "task_day_first_rows",
  "task_hourly_starts",
  "task_daily_stats",
  "tasks",
  "task_sheet_members",
  "task_goals",
  "players",
  "plays",
  "attempts",
  "hints",
  "daily_words",
  "league_meta",
])

const DATE_NAME = /(^date$|_date$|_at$|^date_|^created|^updated|^computed|^opened|^submitted|^logged|^marked|^posted|^claimed|^completed|^fetched|^synced|^first_|^last_|^read_|^sent_|^start_time|^end_time$)/

const TS_PRIORITY = [
  "updated_at",
  "read_at",
  "computed_at",
  "created_at",
  "last_used_at",
  "last_submitted_at",
  "first_seen_at",
  "fetched_at",
  "marked_at",
  "posted_at",
  "opened_at",
  "logged_in_at",
  "claimed_at",
  "completed_at",
  "synced_at",
]

const IDENTITY_COLUMNS = new Set(["seq"])

function loadLocalEnv(): void {
  let raw: string
  try {
    raw = readFileSync(".env.local", "utf8")
  } catch {
    return
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const i = trimmed.indexOf("=")
    if (i === -1) continue
    const key = trimmed.slice(0, i).trim()
    if (process.env[key] !== undefined) continue
    process.env[key] = trimmed.slice(i + 1).trim().replace(/^["']|["']$/g, "")
  }
}

function canonicalValue(value: unknown): string {
  if (value === null || value === undefined) return ""
  if (typeof value === "number") return value.toFixed(6)
  if (typeof value === "bigint") return value.toString()
  if (typeof value === "boolean") return value ? "1" : "0"
  const text = String(value)
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text).toFixed(6)
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(text)) {
    const hasZone = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/.test(text)
    const iso = text
      .replace(" ", "T")
      .replace(/([+-]\d{2})(\d{2})?$/, (_m, hours: string, minutes?: string) => `${hours}:${minutes ?? "00"}`)
    const ms = Date.parse(hasZone ? iso : `${iso}Z`)
    if (Number.isFinite(ms)) {
      return ms % 86400000 === 0 ? new Date(ms).toISOString().slice(0, 10) : String(ms)
    }
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text
  return text
}

function canonicalRow(row: Json, columns: string[]): string {
  return columns
    .filter((key) => !(IDENTITY_COLUMNS.has(key)))
    .map((key) => `${key}=${canonicalValue(row[key])}`)
    .join("\u0001")
}

function rowKey(row: Json, pk: string[]): string {
  return pk.map((key) => canonicalValue(row[key])).join("\u0001")
}

function dateInRange(value: unknown): boolean {
  if (value === null || value === undefined) return false
  const text = String(value)
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text >= RANGE_FROM && text <= RANGE_TO
  const hasZone = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/.test(text)
  const iso = text
    .replace(" ", "T")
    .replace(/([+-]\d{2})(\d{2})?$/, (_m, hours: string, minutes?: string) => `${hours}:${minutes ?? "00"}`)
  const ms = Date.parse(hasZone ? iso : `${iso}Z`)
  if (Number.isFinite(ms)) {
    const date = new Date(ms - 3 * 3600 * 1000).toISOString().slice(0, 10)
    return date >= RANGE_FROM && date <= RANGE_TO
  }
  if (/^\d+$/.test(text)) {
    const n = Number(text)
    const date = new Date(n < 1e12 ? n * 1000 : n)
    if (Number.isFinite(date.getTime())) {
      const art = new Date(date.getTime() - 3 * 3600 * 1000).toISOString().slice(0, 10)
      return art >= RANGE_FROM && art <= RANGE_TO
    }
  }
  return false
}

function inRange(row: Json, columns: string[]): boolean {
  const dateColumns = columns.filter((key) => DATE_NAME.test(key))
  if (dateColumns.length === 0) return true
  return dateColumns.some((key) => dateInRange(row[key]))
}

function timestampOf(row: Json, columns: string[]): number {
  for (const key of TS_PRIORITY) {
    if (!columns.includes(key)) continue
    const canonical = canonicalValue(row[key])
    const ms = Number(canonical)
    if (Number.isFinite(ms) && ms > 0) return ms
    const parsed = Date.parse(String(row[key] ?? ""))
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

type TableResult = {
  table: string
  sourceInRange: number
  targetInRange: number
  sourceOnly: number
  targetOnly: number
  changed: number
  sourceNewer: number
  targetNewer: number
  noTimestamp: number
}

async function main(): Promise<void> {
  loadLocalEnv()
  if (!process.env.SUPABASE_DB_URL && !process.env.DATABASE_URL) {
    console.error("BLOCKED — falta SUPABASE_DB_URL en .env.local")
    process.exitCode = 2
    return
  }
  const source = createClient({
    url: process.env.TURSO_DATABASE_URL ?? `file:${process.cwd()}/data/tracker.db`,
    authToken: process.env.TURSO_AUTH_TOKEN,
  })
  console.log(
    `SOURCE — ${process.env.TURSO_DATABASE_URL ? "Turso remoto (solo lectura)" : "snapshot local"}`,
  )
  const db = getDrizzleDb()
  const results: TableResult[] = []

  for (const table of TABLE_NAMES) {
    if (SKIP.has(table)) continue
    try {
      const info = await source.execute(`pragma table_info("${table}")`)
      const pk = (info.rows as unknown as Array<{ name: string; pk: number }>)
        .filter((column) => Number(column.pk) > 0)
        .map((column) => column.name)
      if (pk.length === 0) continue

      const sourceRows = (await source.execute(`select * from "${table}"`)).rows as Json[]
      const targetRows = (await db.execute(
        sql.raw(`select * from ${TRACKER_SCHEMA_SQL}."${table}"`),
      )) as unknown as Json[]
      if (sourceRows.length === 0 && targetRows.length === 0) continue

      const sourceKeys = new Set(Object.keys(sourceRows[0] ?? {}))
      const targetKeys = new Set(Object.keys(targetRows[0] ?? {}))
      const columns = [...sourceKeys].filter((key) => targetKeys.has(key)).sort()
      if (!pk.every((key) => columns.includes(key))) continue

      const targetByKey = new Map<string, Json>()
      for (const row of targetRows) targetByKey.set(rowKey(row, pk), row)

      const targetInRangeKeys = new Set<string>()
      for (const row of targetRows) {
        if (inRange(row, columns)) targetInRangeKeys.add(rowKey(row, pk))
      }

      let sourceInRange = 0
      let targetInRange = 0
      let sourceOnly = 0
      let targetOnly = 0
      let changed = 0
      let sourceNewer = 0
      let targetNewer = 0
      let noTimestamp = 0
      const sourceInRangeKeys = new Set<string>()

      for (const row of sourceRows) {
        if (!inRange(row, columns)) continue
        sourceInRange += 1
        const key = rowKey(row, pk)
        sourceInRangeKeys.add(key)
        const target = targetByKey.get(key)
        if (!target) {
          sourceOnly += 1
          continue
        }
        if (canonicalRow(row, columns) !== canonicalRow(target, columns)) {
          changed += 1
          const srcTs = timestampOf(row, columns)
          const tgtTs = timestampOf(target, columns)
          if (srcTs > tgtTs) sourceNewer += 1
          else if (tgtTs > srcTs) targetNewer += 1
          else noTimestamp += 1
        }
      }

      for (const key of targetInRangeKeys) {
        targetInRange += 1
        if (!sourceInRangeKeys.has(key)) targetOnly += 1
      }

      if (sourceInRange + targetInRange + sourceOnly + targetOnly + changed > 0) {
        results.push({
          table,
          sourceInRange,
          targetInRange,
          sourceOnly,
          targetOnly,
          changed,
          sourceNewer,
          targetNewer,
          noTimestamp,
        })
      }
    } catch (error) {
      results.push({
        table,
        sourceInRange: -1,
        targetInRange: -1,
        sourceOnly: -1,
        targetOnly: -1,
        changed: -1,
        sourceNewer: -1,
        targetNewer: -1,
        noTimestamp: -1,
      })
      console.log(`ERROR — ${table}: ${error instanceof Error ? error.message.slice(0, 120) : error}`)
    }
  }

  console.log(
    "TABLE | source_in_range | target_in_range | source_only | target_only | changed | source_newer | target_newer | no_ts",
  )
  for (const row of results) {
    if (row.sourceOnly === 0 && row.targetOnly === 0 && row.changed === 0) continue
    console.log(
      `${row.table} | ${row.sourceInRange} | ${row.targetInRange} | ${row.sourceOnly} | ${row.targetOnly} | ${row.changed} | ${row.sourceNewer} | ${row.targetNewer} | ${row.noTimestamp}`,
    )
  }

  await source.close()
  await closeDrizzle()
}

main().catch(async (error) => {
  console.error("FAIL —", error instanceof Error ? error.message : error)
  await closeDrizzle().catch(() => undefined)
  process.exitCode = 1
})
