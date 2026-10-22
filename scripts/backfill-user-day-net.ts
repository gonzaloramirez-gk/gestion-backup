/**
 * Backfill de `net_seconds` / `net_intervals_json` (migración 114).
 *
 * Recalcula desde `intervals_json` —que ya está persistido— la unión NETA de
 * almuerzo (12:55–14:05) y breaks (11:00–11:15 / 16:00–16:15). No toca crudos:
 * la matemática vive en `lib/domain/user-day-time.ts` (fuente única de baches).
 *
 * Idempotente y reanudable: solo procesa filas con `net_seconds IS NULL`, en
 * páginas de 500 por PK. Los writers nuevos ya escriben el neto, así que esto
 * es para el histórico.
 *
 * Uso:
 *   npx tsx scripts/backfill-user-day-net.ts                 # desde 2026-09-01
 *   npx tsx scripts/backfill-user-day-net.ts --desde=2026-08-01
 *
 * Prod (Turso): correr con TURSO_DATABASE_URL + TURSO_AUTH_TOKEN en el env.
 */
import { getDb } from "../lib/db/connection"
import { rowNetIntervalsJson, rowNetSeconds } from "../lib/domain/user-day-time"

const DEFAULT_DESDE = "2026-09-01"
const PAGE_SIZE = 500

function argDesde(): string {
  const raw = process.argv.find((arg) => arg.startsWith("--desde="))
  const value = raw?.slice("--desde=".length).trim()
  return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : DEFAULT_DESDE
}

type PendingRow = {
  art_date: string
  source: string
  scope_id: string
  user_key: string
  intervals_json: string
}

async function main(): Promise<void> {
  const client = await getDb()
  const desde = argDesde()

  const total = await client.execute({
    sql: "SELECT COUNT(*) AS n FROM initiative_user_time_days WHERE net_seconds IS NULL AND art_date >= ?",
    args: [desde],
  })
  const pending = Number((total.rows[0] as unknown as { n: number }).n ?? 0)
  console.log(`filas pendientes desde ${desde}: ${pending}`)
  if (pending === 0) return

  let updated = 0
  let loops = 0
  for (;;) {
    loops += 1
    const page = await client.execute({
      sql: `SELECT art_date, source, scope_id, user_key, intervals_json
            FROM initiative_user_time_days
            WHERE net_seconds IS NULL AND art_date >= ?
            ORDER BY art_date, source, scope_id, user_key
            LIMIT ?`,
      args: [desde, PAGE_SIZE],
    })
    const rows = page.rows as unknown as PendingRow[]
    if (rows.length === 0) break

    const statements = rows.map((row) => ({
      sql: `UPDATE initiative_user_time_days
            SET net_seconds = ?, net_intervals_json = ?
            WHERE art_date = ? AND source = ? AND scope_id = ? AND user_key = ?`,
      args: [
        Math.max(0, Math.trunc(rowNetSeconds({ net_seconds: null, intervals_json: row.intervals_json }))),
        rowNetIntervalsJson({ net_intervals_json: null, intervals_json: row.intervals_json }),
        row.art_date,
        row.source,
        row.scope_id,
        row.user_key,
      ],
    }))
    await client.batch(statements, "write")
    updated += rows.length
    if (loops % 10 === 0 || updated >= pending) {
      console.log(`  ${updated}/${pending}…`)
    }
    if (rows.length < PAGE_SIZE) break
  }

  const remaining = await client.execute({
    sql: "SELECT COUNT(*) AS n FROM initiative_user_time_days WHERE net_seconds IS NULL AND art_date >= ?",
    args: [desde],
  })
  const left = Number((remaining.rows[0] as unknown as { n: number }).n ?? 0)
  console.log(`actualizadas: ${updated} · pendientes restantes: ${left}`)
  if (left > 0) process.exitCode = 1
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
