/**
 * Delivery daily aggregate fold — pure, shared by the boot backfill and the
 * write-path recompute so BOTH derive `initiative_delivery_daily` from raw
 * `initiative_deliveries` rows with the SAME rules the read path
 * (`getInitiativeAnalytics`) uses.
 *
 * Why a shared pure fold instead of two inline copies: the aggregate is never
 * maintained with an incremental arithmetic delta. The recap derives each
 * key's totals from its RAW rows every time, so a `attempt_number > 1` insert
 * can never silently diverge the stored counts. One fold = one source of truth.
 */
import { BACHE_MIN_SECONDS } from "./baches"
import {
  buildNetGaps,
  dedupeDeliveries,
  normalizeDeliveryUsername,
  toInterval,
  type TaskInterval,
} from "./seguimiento"

/** Minimal raw shape the fold consumes (a projection of `initiative_deliveries`). */
export type DeliveryDailyRawRow = {
  art_date: string
  schema_id: string
  rpc_username: string
  task_id: string
  rpc_full_name: string | null
  submitted_at: string
  duration_seconds: number
  attempt_number: number
}

/** One folded `(art_date, schema_id, normalized username)` aggregate row. */
export type DeliveryDailyKey = {
  art_date: string
  schema_id: string
  rpc_username: string
  done_count: number
  retry_count: number
  sum_duration: number
  rpc_full_name: string | null
  last_submitted_at: string | null
}

/**
 * Chronological comparison in MILLISECONDS (invalid/missing last), mirroring
 * `compareDeliveriesBySubmittedAt`. NEVER lexicographic: the RPC mixes
 * `…T…Z` and ` …+00`, whose string order diverges from chronological order.
 */
export function deliveryMsOf(value: string | null): number {
  if (value === null) return Number.NEGATIVE_INFINITY
  const ms = new Date(value).getTime()
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY
}

/** Totals for ONE key (counts, summed duration and the identity extremes). */
export type DeliveryDailyTotals = {
  done_count: number
  retry_count: number
  sum_duration: number
  rpc_full_name: string | null
  last_submitted_at: string | null
}

/**
 * Folds the raw rows of a SINGLE aggregate key. Callers group first: every row
 * must share the key's `(art_date, schema_id)` and normalized username.
 *
 *   - ms-order first, so the winner re-derivation and the first-wins identity
 *     follow the same chronological order the read path sees;
 *   - one winner per `(schema_id, task_id)` via `dedupeDeliveries` (max
 *     attempt_number, tie max submitted_at in ms);
 *   - `done_count` = winners, `retry_count` = rows − winners (attempt-agnostic);
 *   - `rpc_full_name` = first (ms order) subgroup winner's name, the
 *     seed-and-never-update value raw's `member.fullName` keeps;
 *   - `last_submitted_at` = the key's ms-max winner string.
 */
export function foldDeliveryDailyTotals(rows: DeliveryDailyRawRow[]): DeliveryDailyTotals {
  const ordered = [...rows].sort((a, b) => deliveryMsOf(a.submitted_at) - deliveryMsOf(b.submitted_at))
  const winners = dedupeDeliveries(ordered)

  let sumDuration = 0
  let lastMs = Number.NEGATIVE_INFINITY
  let lastSubmittedAt: string | null = null
  for (const winner of winners) {
    sumDuration += winner.duration_seconds
    const winnerMs = deliveryMsOf(winner.submitted_at)
    if (winnerMs > lastMs) {
      lastMs = winnerMs
      lastSubmittedAt = winner.submitted_at
    }
  }

  return {
    done_count: winners.length,
    retry_count: rows.length - winners.length,
    sum_duration: sumDuration,
    rpc_full_name: winners[0]?.rpc_full_name ?? null,
    last_submitted_at: lastSubmittedAt,
  }
}

/**
 * Groups raw rows into aggregate rows keyed by
 * `(art_date, schema_id, normalizeDeliveryUsername(rpc_username))`. The stored
 * username is the NORMALIZED key — never re-normalize a stored key.
 */
export function foldDeliveryDaily(rows: DeliveryDailyRawRow[]): DeliveryDailyKey[] {
  type Group = { art_date: string; schema_id: string; rpc_username: string; rows: DeliveryDailyRawRow[] }
  const groups = new Map<string, Group>()
  for (const row of rows) {
    const username = normalizeDeliveryUsername(row.rpc_username)
    const key = `${row.art_date}\u0000${row.schema_id}\u0000${username}`
    const group = groups.get(key)
    if (group) group.rows.push(row)
    else groups.set(key, { art_date: row.art_date, schema_id: row.schema_id, rpc_username: username, rows: [row] })
  }

  const out: DeliveryDailyKey[] = []
  for (const group of groups.values()) {
    out.push({
      art_date: group.art_date,
      schema_id: group.schema_id,
      rpc_username: group.rpc_username,
      ...foldDeliveryDailyTotals(group.rows),
    })
  }
  return out
}

/** One folded `(art_date, schema_id, normalized username)` gap-stat row (084). */
export type DeliveryGapStatsKey = {
  art_date: string
  schema_id: string
  rpc_username: string
  /** Baches intra-día (≥ `BACHE_MIN_SECONDS`) del par, en segundos. */
  bache_seconds: number
  /** Cantidad de baches contados (mismo criterio que `totalSeconds`). */
  bache_count: number
}

/**
 * Folds the raw rows into the DAILY gap aggregate `initiative_daily_gap_stats`
 * (migration 084, rework-baches T6.3). Shared by the boot backfill and the
 * write-path maintenance (`recomputeDeliveryDaily`) so BOTH derive the daily
 * bache from the same raw rows with the SAME rule the read path
 * (`aggregateMemberDeliveries`) uses: dedupe per `(schema_id, task_id)` and
 * `buildNetGaps` counted (threshold `BACHE_MIN_SECONDS`).
 *
 * No meetings/busy input: the maintenance rides the raw-row load (no extra
 * meetings query per render). Dates never re-synced keep whatever the writer
 * persisted (forward-only, R8.1).
 */
export function foldDeliveryGapStats(rows: DeliveryDailyRawRow[]): DeliveryGapStatsKey[] {
  type Group = { art_date: string; schema_id: string; rpc_username: string; rows: DeliveryDailyRawRow[] }
  const groups = new Map<string, Group>()
  for (const row of rows) {
    const username = normalizeDeliveryUsername(row.rpc_username)
    const key = `${row.art_date}\u0000${row.schema_id}\u0000${username}`
    const group = groups.get(key)
    if (group) group.rows.push(row)
    else groups.set(key, { art_date: row.art_date, schema_id: row.schema_id, rpc_username: username, rows: [row] })
  }

  const out: DeliveryGapStatsKey[] = []
  for (const group of groups.values()) {
    const winners = dedupeDeliveries(group.rows)
    const intervals: TaskInterval[] = []
    for (const winner of winners) {
      const interval = toInterval(winner.submitted_at, winner.duration_seconds)
      if (interval) intervals.push(interval)
    }
    const gaps = buildNetGaps(intervals, { thresholdSeconds: BACHE_MIN_SECONDS })
    out.push({
      art_date: group.art_date,
      schema_id: group.schema_id,
      rpc_username: group.rpc_username,
      bache_seconds: gaps.totalSeconds,
      bache_count: gaps.counted.length,
    })
  }
  return out
}
