-- 074_read_optimization.sql — covering indexes for the hottest analytics reads.
--
-- Behavior-preserving and additive: no column/data/window/filter change. The
-- /analytics panel reads whole task/range partitions; these indexes let SQLite
-- answer them with an index-only scan ("COVERING INDEX") so it stops fetching
-- the table row for every match, and let the celula member filter be pushed
-- down to an index seek instead of filtering after a full scan.
--
-- Measured on the prod copy (data/tracker.db, 2026-09):
--   task_sheet_rows        149,384 rows (M6 task = 109,468)
--   initiative_deliveries  145,568 rows over 17 art_date days
--   task_daily_stats         5,147 rows
--
-- (1) REMOVED: `idx_sheet_rows_hourly_cover` used to serve `queryHourlyByDate`
--     (WHERE task_id = ? AND timestamp_start IS NOT NULL, GROUP BY member_id,
--     date, CAST(substr(timestamp_start, 12, 2) AS INTEGER)).
--     That read now seeks the `task_hourly_starts` aggregate (migration 075),
--     so the index has no consumer and migration 076 drops it. The CREATE was
--     deleted here too so a fresh install never creates it at all.

-- 2) listDeliveriesByRange (SELECT d.* LEFT JOIN initiatives): WHERE
--    art_date >= ? AND art_date <= ?. Before: SEARCH
--    idx_initiative_deliveries_art_date (non-covering) + table fetch per row.
--    This index carries every delivery column, so the range scan is
--    index-only; the LEFT JOIN still seeks the 16-row initiatives catalog.
--    art_date leads (range) and schema_id follows (the ?schema= variant
--    filters it); the remaining columns are index payload.
CREATE INDEX IF NOT EXISTS idx_initiative_deliveries_range_cover
  ON initiative_deliveries (
    art_date, schema_id, event_id, task_id, rpc_user_id, rpc_username,
    rpc_full_name, task_type, submitted_at, duration_seconds,
    attempt_number, team_owner, bu, track, activity
  );

-- 3) queryCoverage: GROUP BY member_id over task_daily_stats result = 'done'.
--    A member-first key serves the GROUP BY; the coverage columns travel along
--    so the scan is index-only.
CREATE INDEX IF NOT EXISTS idx_task_daily_stats_coverage_cover
  ON task_daily_stats (
    task_id, result, member_id, coverage_start, coverage_end,
    date, count, total_gap_seconds, avg_elapsed_seconds
  );

-- 4) queryDailyCoverage: the same filter, ORDER BY date DESC, member_id.
--    A date-first key keeps the day ordering on the index and carries the
--    selected columns. queryDailySeries is deliberately pinned to
--    ORDER BY date, rowid in the service (its running average is order
--    dependent), so it keeps using idx_task_daily_stats_result_date.
CREATE INDEX IF NOT EXISTS idx_task_daily_stats_series_cover
  ON task_daily_stats (
    task_id, result, date, member_id, count, total_gap_seconds,
    avg_elapsed_seconds, coverage_start, coverage_end
  );
