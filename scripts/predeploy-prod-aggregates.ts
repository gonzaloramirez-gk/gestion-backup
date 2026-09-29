/**
 * Predeploy: apply pending migrations + aggregates backfill against PROD Turso,
 * out-of-band, BEFORE routing app traffic.
 *
 * Why this exists: the delivery-daily backfill reads ~145k raw rows and must
 * not run inside a serverless cold start (first request per instance), where
 * concurrent boots race (both DELETE + plain INSERT the aggregate) and the
 * 145k-row pull over HTTP risks a function timeout. Running it once, from a
 * trusted machine, removes that window: later boots see the completion marker
 * and skip it in ~1 ms.
 *
 * SAFETY:
 * - Refuses to run unless TURSO_DATABASE_URL points at a REMOTE libsql://
 *   database. It will NEVER touch a local file: DB. This is deliberate: the
 *   whole point is to prepare prod, not dev.
 * - Default mode is DRY RUN (read-only): reports pending migrations, aggregate
 *   row counts, and the completion-marker state without writing anything.
 * - Pass --apply to actually run. Even then, every step is idempotent:
 *   migrate() skips recorded files, and the backfill rebuilds + marks complete.
 *
 * Usage:
 *   1. Get TURSO_DATABASE_URL + TURSO_AUTH_TOKEN from the Vercel project
 *      (or the Turso dashboard) for the PRODUCTION database.
 *   2. Dry run (safe, read-only):
 *        $env:TURSO_DATABASE_URL="libsql://..."; $env:TURSO_AUTH_TOKEN="..."; node --import tsx scripts/predeploy-prod-aggregates.ts
 *   3. Apply:
 *        node --import tsx scripts/predeploy-prod-aggregates.ts --apply
 *   4. Confirm the marker, then commit + push to main. Deploys afterwards will
 *      find the marker and skip the backfill.
 */
import { createClient, type Client } from "@libsql/client"

import { migrate } from "../lib/db/migrate"
import {
  backfillDeliveryDaily,
  DELIVERY_DAILY_BACKFILL_KEY,
} from "../lib/db/backfill-delivery-daily"

const APPLY = process.argv.includes("--apply")

function requireProdUrl(): string {
  const url = process.env.TURSO_DATABASE_URL
  if (!url) {
    throw new Error(
      "TURSO_DATABASE_URL is not set. Point it at the PRODUCTION Turso database (libsql://...). Refusing to run.",
    )
  }
  if (url.startsWith("file:") || url.endsWith(".db") || !url.includes("://")) {
    throw new Error(
      `Refusing to run against a non-remote database URL (${url}). This script only targets remote libsql:// production databases.`,
    )
  }
  return url
}

async function pendingMigrations(client: Client): Promise<string[]> {
  const { readdirSync } = await import("node:fs")
  const { MIGRATIONS_DIR } = await import("../lib/db/paths")
  let applied = new Set<string>()
  try {
    const rows = await client.execute("SELECT version FROM schema_migrations")
    applied = new Set(rows.rows.map((r) => String((r as unknown as { version: string }).version)))
  } catch {
    applied = new Set()
  }
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b))
    .filter((f) => !applied.has(f))
}

async function main(): Promise<void> {
  const url = requireProdUrl()
  const mode = APPLY ? "APPLY" : "DRY-RUN (read-only)"
  console.log(`[predeploy] mode=${mode}`)
  console.log(`[predeploy] target=${url.replace(/\/\/.*@/, "//***@")}`)

  const client = createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN })

  const pending = await pendingMigrations(client)
  console.log(`[predeploy] pending migrations: ${pending.length ? pending.join(", ") : "(none)"}`)

  const count = async (sql: string): Promise<number | string> => {
    try {
      const r = await client.execute(sql)
      return Number((r.rows[0] as unknown as { n: number }).n)
    } catch {
      return "(table missing)"
    }
  }
  console.log(`[predeploy] task_hourly_starts rows: ${await count("SELECT COUNT(*) AS n FROM task_hourly_starts")}`)
  console.log(
    `[predeploy] initiative_delivery_daily rows: ${await count("SELECT COUNT(*) AS n FROM initiative_delivery_daily")}`,
  )
  let marker: string | null = null
  try {
    const r = await client.execute(
      "SELECT value FROM initiative_delivery_daily_meta WHERE key = ?",
      [DELIVERY_DAILY_BACKFILL_KEY],
    )
    marker = r.rows.length > 0 ? String((r.rows[0] as unknown as { value: string }).value) : null
  } catch {
    marker = null
  }
  console.log(`[predeploy] backfill-complete marker: ${marker ?? "(absent)"}`)

  if (!APPLY) {
    console.log("[predeploy] dry run done â€” nothing was written. Re-run with --apply to run it.")
    client.close()
    return
  }

  const t0 = Date.now()
  await migrate(client)
  console.log(`[predeploy] migrate done in ${Date.now() - t0} ms`)

  const t1 = Date.now()
  const backfill = await backfillDeliveryDaily(client)
  console.log(
    `[predeploy] backfillDeliveryDaily done in ${Date.now() - t1} ms: rows=${backfill.rows} skippedRun=${backfill.skippedRun}`,
  )

  const finalMarker = await client.execute(
    "SELECT value FROM initiative_delivery_daily_meta WHERE key = ?",
    [DELIVERY_DAILY_BACKFILL_KEY],
  )
  const aggCount = await client.execute("SELECT COUNT(*) AS n FROM initiative_delivery_daily")
  console.log(
    `[predeploy] VERIFY marker: ${finalMarker.rows.length > 0 ? "present" : "MISSING"}; aggregate rows: ${Number((aggCount.rows[0] as unknown as { n: number }).n)}`,
  )
  if (finalMarker.rows.length === 0) {
    throw new Error("[predeploy] FAILED: completion marker absent after backfill. Do NOT deploy yet.")
  }
  console.log("[predeploy] OK â€” prod is ready. Safe to commit + push to main.")
  client.close()
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})

