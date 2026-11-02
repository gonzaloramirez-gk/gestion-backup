/**
 * Delivery daily aggregate backfill — populates `initiative_delivery_daily`
 * (migration 077, DDL only) from the raw `initiative_deliveries` rows.
 *
 * Runs at boot right after `migrate()`, mirroring `backfillPeople`. The
 * population MUST be JS (not the SQL migration) because the aggregate key is
 * `normalizeDeliveryUsername(rpc_username)` = `trim().toLowerCase()`, and
 * SQLite `lower()` is ASCII-only: it would leave `ÑANDÚ` uppercase and split
 * the key, breaking parity with the live read path.
 *
 * The fold itself lives in the shared pure module `lib/domain/delivery-daily`
 * so the write-path recompute (`recomputeDeliveryDaily`) derives the exact
 * same totals — one source of truth, never two copies that can drift.
 *
 * Idempotency is guarded by a COMPLETION MARKER (`initiative_delivery_daily_meta`,
 * migration 078, key `backfill-complete`), NOT by an "any rows exist" check.
 * The marker is written ONLY after the final insert chunk commits, so a crash
 * mid-population leaves the guard clear and the next boot rebuilds from
 * scratch. An "any rows exist" guard would instead see the partial table and
 * skip forever — silent under-counting in production. Once the marker exists,
 * write-path maintenance (`recomputeDeliveryDaily`) keeps the aggregate in sync.
 */
import type { Client } from "@libsql/client"

import { foldDeliveryDaily, type DeliveryDailyRawRow } from "@/lib/domain/delivery-daily"
import { foldEffectiveUserDayUnion, foldDeliveryUserDayUnion } from "@/lib/domain/user-day-time"

/** Completion-marker key in `initiative_delivery_daily_meta` (migration 078). */
export const DELIVERY_DAILY_BACKFILL_KEY = "backfill-complete"

const INSERT_SQL = `INSERT INTO initiative_delivery_daily
    (art_date, schema_id, rpc_username, done_count, retry_count,
     sum_duration, rpc_full_name, last_submitted_at, first_start_at, sum_valid_duration)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`

export type DeliveryDailyBackfillResult = {
  /** Aggregate rows inserted (0 when the run was skipped). */
  rows: number
  /** True when the run was skipped because the completion marker was present. */
  skippedRun: boolean
}

export async function backfillDeliveryDaily(client: Client): Promise<DeliveryDailyBackfillResult> {
  // Completion marker, not a row count: a partial table (crash between chunks)
  // has no marker and must be completed on the next run.
  const marker = await client.execute(
    "SELECT value FROM initiative_delivery_daily_meta WHERE key = ?",
    [DELIVERY_DAILY_BACKFILL_KEY],
  )
  if (marker.rows.length > 0) return { rows: 0, skippedRun: true }

  // Lectura POR DÍA (bounded): una sola query con TODAS las entregas (~413k
  // filas, ~19 MB de respuesta) revienta el límite de hrana/Turso
  // (`mem_hrana_response` → socket cerrado a mitad) — incidente prod
  // 2026-10-13. Mismo fold compartido, aplicado por partición diaria.
  const dateResult = await client.execute(
    "SELECT DISTINCT art_date FROM initiative_deliveries ORDER BY art_date",
  )
  const dates = dateResult.rows.map((row) => String(row.art_date))
  if (dates.length === 0) return { rows: 0, skippedRun: false }

  const aggregates: ReturnType<typeof foldDeliveryDaily> = []
  const userDayUnions: ReturnType<typeof foldDeliveryUserDayUnion> = []
  const effectiveUnions: ReturnType<typeof foldEffectiveUserDayUnion> = []
  for (const date of dates) {
    const dayResult = await client.execute({
      sql: `SELECT art_date, schema_id, rpc_username, task_id, rpc_full_name,
                   submitted_at, duration_seconds, attempt_number
            FROM initiative_deliveries WHERE art_date = ?`,
      args: [date],
    })
    const dayRows = dayResult.rows as unknown as DeliveryDailyRawRow[]
    aggregates.push(...foldDeliveryDaily(dayRows))
    userDayUnions.push(...foldDeliveryUserDayUnion(dayRows))
    effectiveUnions.push(...foldEffectiveUserDayUnion(dayRows))
  }

  // Nothing to fold: do NOT write the marker. There is no population to mark
  // complete, so the next boot simply re-checks (cheap over an empty table);
  // marking here would let the guard claim completion over a dataset with no
  // aggregate work behind it.
  if (aggregates.length === 0) return { rows: 0, skippedRun: false }

  // Rebuild from scratch: clear any partial leftovers (a legacy crash or a
  // manual insert) so the re-insert below cannot collide on the PK. Chunked
  // `client.batch` (atomic per batch; `transaction()` is avoided repo-wide —
  // orphan connection in libsql) with the marker LAST: its presence proves the
  // whole population finished.
  await client.execute("DELETE FROM initiative_delivery_daily")

  for (let i = 0; i < aggregates.length; i += 500) {
    const chunk = aggregates.slice(i, i + 500)
    await client.batch(
      chunk.map((row) => ({
        sql: INSERT_SQL,
        args: [
          row.art_date,
          row.schema_id,
          row.rpc_username,
          row.done_count,
          row.retry_count,
          row.sum_duration,
          row.rpc_full_name,
          row.last_submitted_at,
          row.first_start_at,
          row.sum_valid_duration,
        ],
      })),
      "write",
    )
  }

  // Uniones por día/iniciativa/usuario (106): fold acumulado por día en el loop
  // de arriba — el "bruto efectivo" que las vistas de /analytics leen sin tocar raw.
  await client.execute("DELETE FROM initiative_user_time_days WHERE source = 'supabase'")

  for (let i = 0; i < userDayUnions.length; i += 500) {
    const chunk = userDayUnions.slice(i, i + 500)
    await client.batch(
      chunk.map((row) => ({
        sql: `INSERT INTO initiative_user_time_days
                (art_date, source, scope_id, user_key, union_seconds, intervals_json, net_seconds, net_intervals_json, computed_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          row.artDate,
          row.source,
          row.scopeId,
          row.userKey,
          Math.max(0, Math.trunc(row.unionSeconds)),
          row.intervalsJson,
          Math.max(0, Math.trunc(row.netSeconds)),
          row.netIntervalsJson,
          new Date().toISOString(),
        ],
      })),
      "write",
    )
  }

  // Tiempo efectivo (116): las filas se acaban de recrear, así que las columnas
  // efectivas arrancan en NULL y este pass las completa. Mismo fold cross-
  // iniciativa que el write path (`recomputeEffectiveUserDays`).
  const effectiveSql = `UPDATE initiative_user_time_days
    SET effective_union_seconds = ?, effective_intervals_json = ?,
        net_effective_seconds = ?, net_effective_intervals_json = ?
    WHERE art_date = ? AND source = 'supabase' AND scope_id = ? AND user_key = ?`
  for (let i = 0; i < effectiveUnions.length; i += 500) {
    const chunk = effectiveUnions.slice(i, i + 500)
    await client.batch(
      chunk.map((row) => ({
        sql: effectiveSql,
        args: [
          Math.max(0, Math.trunc(row.unionSeconds)),
          row.intervalsJson,
          Math.max(0, Math.trunc(row.netSeconds)),
          row.netIntervalsJson,
          row.artDate,
          row.scopeId,
          row.userKey,
        ],
      })),
      "write",
    )
  }

  await client.execute({
    sql: "INSERT INTO initiative_delivery_daily_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    args: [DELIVERY_DAILY_BACKFILL_KEY, new Date().toISOString()],
  })

  return { rows: aggregates.length, skippedRun: false }
}
