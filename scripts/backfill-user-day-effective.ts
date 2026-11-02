/**
 * Backfill del tiempo EFECTIVO (migración 116).
 *
 * Completa `effective_union_seconds`, `effective_intervals_json`,
 * `net_effective_seconds` y `net_effective_intervals_json` desde las entregas
 * crudas, con el clamp cross-iniciativa: el inicio de cada entrega se recorta
 * al fin de la última entrega de la misma persona en el día (cualquier
 * iniciativa). La matemática vive en `lib/domain/user-day-time.ts` y el writer
 * en `recomputeEffectiveUserDays` — una sola fuente de verdad.
 *
 * Idempotente y reanudable: solo procesa días con alguna fila pendiente
 * (`net_effective_seconds IS NULL`) de plataforma, día por día.
 *
 * Uso:
 *   npx tsx scripts/backfill-user-day-effective.ts                 # desde 2026-09-01
 *   npx tsx scripts/backfill-user-day-effective.ts --desde=2026-08-01
 *
 * Prod (Turso): correr con TURSO_DATABASE_URL + TURSO_AUTH_TOKEN en el env.
 */
import { getDb } from "../lib/db/connection"
import { recomputeEffectiveUserDays } from "../lib/db/repos/initiatives"

const DEFAULT_DESDE = "2026-09-01"

function argDesde(): string {
  const raw = process.argv.find((arg) => arg.startsWith("--desde="))
  const value = raw?.slice("--desde=".length).trim()
  return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : DEFAULT_DESDE
}

async function pendingDates(desde: string): Promise<string[]> {
  const client = await getDb()
  const result = await client.execute({
    sql: `SELECT DISTINCT art_date
          FROM initiative_user_time_days
          WHERE source = 'supabase' AND net_effective_seconds IS NULL AND art_date >= ?
          ORDER BY art_date`,
    args: [desde],
  })
  return result.rows.map((row) => String(row.art_date))
}

async function main(): Promise<void> {
  const desde = argDesde()
  const dates = await pendingDates(desde)
  console.log(`días pendientes desde ${desde}: ${dates.length}`)
  if (dates.length === 0) return

  let done = 0
  for (const date of dates) {
    const { rows } = await recomputeEffectiveUserDays([date])
    done += 1
    if (done % 10 === 0 || done === dates.length) {
      console.log(`  ${done}/${dates.length} días · ${date} · ${rows} filas`)
    }
  }

  const left = await pendingDates(desde)
  console.log(`días actualizados: ${done} · pendientes restantes: ${left.length}`)
  if (left.length > 0) process.exitCode = 1
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
