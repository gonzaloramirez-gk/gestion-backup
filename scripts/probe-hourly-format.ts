/**
 * Probe: quantify unnormalized / legacy timestamps in `task_sheet_rows`.
 *
 * Purpose: before trusting the hourly aggregate's parity predicate
 * (`timestamp_start IS NOT NULL` — R1), know how many rows are NOT in the
 * canonical `YYYY-MM-DD HH:MM:SS` shape and how many would derive an
 * out-of-range hour. The aggregate uses the SAME SQL derivation as the raw
 * query it replaces, so these rows cannot cause divergence — this probe just
 * records the real impact.
 *
 * Runs against the configured DB (data/tracker.db locally, or Turso when
 * TURSO_DATABASE_URL is set). Read-only.
 *
 * Usage:
 *   node --import tsx scripts/probe-hourly-format.ts
 */
import { query } from "../lib/db/query"
import { getDb } from "../lib/db/connection"

type CountRow = { n: number }

async function main(): Promise<void> {
  await getDb()

  const totalRow = await query<CountRow>("SELECT COUNT(*) AS n FROM task_sheet_rows")
  const timestampedRow = await query<CountRow>(
    "SELECT COUNT(*) AS n FROM task_sheet_rows WHERE timestamp_start IS NOT NULL",
  )
  // (a) Non-standard format: not the canonical 19-char shape, or the hour
  // slice is not two digits.
  const nonStandardRow = await query<CountRow>(
    `SELECT COUNT(*) AS n FROM task_sheet_rows
     WHERE timestamp_start IS NOT NULL
       AND (length(timestamp_start) <> 19 OR substr(timestamp_start, 12, 2) NOT GLOB '[0-9][0-9]')`,
  )
  // (b) R1-related: derives an hour outside 00-23 (would only matter if the
  // series window ever widened past 9..17, but recorded for completeness).
  const badHourRow = await query<CountRow>(
    `SELECT COUNT(*) AS n FROM task_sheet_rows
     WHERE timestamp_start IS NOT NULL
       AND CAST(substr(timestamp_start, 12, 2) AS INTEGER) NOT BETWEEN 0 AND 23`,
  )

  const total = Number(totalRow[0]?.n ?? 0)
  const timestamped = Number(timestampedRow[0]?.n ?? 0)
  const nonStandard = Number(nonStandardRow[0]?.n ?? 0)
  const badHour = Number(badHourRow[0]?.n ?? 0)

  console.log("[probe-hourly-format] task_sheet_rows")
  console.log(`  total rows                     : ${total}`)
  console.log(`  timestamp_start IS NOT NULL    : ${timestamped}`)
  console.log(`  non-standard format (a)        : ${nonStandard}`)
  console.log(`  hour outside 00-23 (b)         : ${badHour}`)
}

main().catch((error) => {
  console.error("[probe-hourly-format] fatal:", error)
  process.exit(1)
})
