-- 040_gap_windows.sql — per-day gap windows (from → to, seconds) for "done" rows.
-- The PM detail dialog reads these so the card and the modal share the SAME
-- synced data and the modal can show each gap's start/end time.
ALTER TABLE task_daily_stats ADD COLUMN gap_windows_json TEXT;
