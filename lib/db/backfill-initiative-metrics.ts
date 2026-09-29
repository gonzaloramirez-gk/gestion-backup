/**
 * Boot backfill de `initiative_daily_gap_stats` (migración 084, DDL only) —
 * rework-baches T6.5, estilo 077.
 *
 * Corre en el boot después de `migrate()`, espejo de `backfillDeliveryDaily`.
 * La población es JS (no la migración SQL) porque el fold comparte la
 * normalización de claves (`normalizeDeliveryUsername` = `trim().toLowerCase()`)
 * con el read path — SQLite `lower()` es ASCII-only y partiría `ÑANDÚ`.
 *
 * Idempotencia por MARCADOR de completitud (misma tabla `initiative_delivery_daily_meta`
 * de 078, clave propia): se escribe SOLO después del último chunk, así un crash
 * a mitad deja el guard limpio y el próximo boot reconstruye desde cero. Una vez
 * marcado, la mantención en vivo (`recomputeDeliveryDaily`) lo mantiene al día.
 */
import type { Client } from "@libsql/client"

import { foldDeliveryGapStats, type DeliveryDailyRawRow } from "@/lib/domain/delivery-daily"

/** Clave de completitud propia en `initiative_delivery_daily_meta` (078). */
export const INITIATIVE_GAP_STATS_BACKFILL_KEY = "initiative-gap-stats-backfill-complete"

const INSERT_SQL = `INSERT INTO initiative_daily_gap_stats
    (art_date, schema_id, rpc_username, bache_seconds, bache_count, computed_at)
  VALUES (?, ?, ?, ?, ?, ?)`

export type InitiativeGapStatsBackfillResult = {
  /** Filas agregadas insertadas (0 cuando la corrida se salteó o no había datos). */
  rows: number
  /** True cuando el marcador de completitud ya estaba presente. */
  skippedRun: boolean
}

export async function backfillInitiativeDailyGapStats(
  client: Client,
): Promise<InitiativeGapStatsBackfillResult> {
  const marker = await client.execute(
    "SELECT value FROM initiative_delivery_daily_meta WHERE key = ?",
    [INITIATIVE_GAP_STATS_BACKFILL_KEY],
  )
  if (marker.rows.length > 0) return { rows: 0, skippedRun: true }

  const rawResult = await client.execute(
    `SELECT art_date, schema_id, rpc_username, task_id, rpc_full_name,
            submitted_at, duration_seconds, attempt_number
     FROM initiative_deliveries`,
  )
  const gapStats = foldDeliveryGapStats(rawResult.rows as unknown as DeliveryDailyRawRow[])

  // Nada que poblar: NO se escribe el marcador (el próximo boot re-chequea,
  // barato sobre tabla vacía); marcarlo reclamaría una completitud sin trabajo.
  if (gapStats.length === 0) return { rows: 0, skippedRun: false }

  // Rebuild from scratch: limpia restos parciales para no chocar con la PK.
  // Chunks de 500 con el marcador AL FINAL: su presencia prueba que terminó.
  await client.execute("DELETE FROM initiative_daily_gap_stats")

  const computedAt = new Date().toISOString()
  for (let i = 0; i < gapStats.length; i += 500) {
    const chunk = gapStats.slice(i, i + 500)
    await client.batch(
      chunk.map((row) => ({
        sql: INSERT_SQL,
        args: [
          row.art_date,
          row.schema_id,
          row.rpc_username,
          row.bache_seconds,
          row.bache_count,
          computedAt,
        ],
      })),
      "write",
    )
  }

  await client.execute({
    sql: "INSERT INTO initiative_delivery_daily_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    args: [INITIATIVE_GAP_STATS_BACKFILL_KEY, new Date().toISOString()],
  })

  return { rows: gapStats.length, skippedRun: false }
}
