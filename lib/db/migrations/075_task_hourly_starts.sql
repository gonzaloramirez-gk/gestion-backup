-- 075_task_hourly_starts.sql — precomputed hourly "starts" histogram.
--
-- /analytics reads the rhythm-by-hour series from task_sheet_rows with a
-- GROUP BY, which on M6 scans ~109k rows per view. Precomputing the COUNT(*)
-- per (task_id, member_id, date, hour) turns that read into a small PK seek
-- over ~10k aggregate rows.
--
-- The value is derived by ONE SQL expression shared by this backfill, the
-- write-path maintenance (recomputeHourlyStartsForDates) and the raw baseline
-- it replaces:
--   hour   = CAST(substr(timestamp_start, 12, 2) AS INTEGER)
--   filter = timestamp_start IS NOT NULL        (parity predicate, R1)
-- That literal predicate matches the query being replaced. An empty ''
-- timestamp legitimately lands at hour 0 and is never rendered (the series
-- window is 9..17), so the /analytics output stays byte-identical.
--
-- WITHOUT ROWID: the table is only ever read by PK seek, so the implicit
-- rowid b-tree is dead weight on every write.
--
-- Idempotent: DELETE + INSERT..SELECT re-derives the exact same content on a
-- re-run (row count and checksum unchanged).

CREATE TABLE IF NOT EXISTS task_hourly_starts (
  task_id   TEXT    NOT NULL,
  member_id TEXT    NOT NULL,
  date      TEXT    NOT NULL,
  hour      INTEGER NOT NULL,
  starts    INTEGER NOT NULL,
  PRIMARY KEY (task_id, member_id, date, hour)
) WITHOUT ROWID;

DELETE FROM task_hourly_starts;

INSERT INTO task_hourly_starts (task_id, member_id, date, hour, starts)
SELECT task_id,
       member_id,
       date,
       CAST(substr(timestamp_start, 12, 2) AS INTEGER) AS hour,
       COUNT(*) AS starts
FROM task_sheet_rows
WHERE timestamp_start IS NOT NULL
GROUP BY task_id, member_id, date, CAST(substr(timestamp_start, 12, 2) AS INTEGER);
