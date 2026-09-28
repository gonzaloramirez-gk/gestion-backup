-- Maintain the exact raw hourly histogram at write time. Reconcile once to
-- remove any stale buckets left by the former per-process cooldown; all
-- subsequent INSERT/UPDATE/DELETE operations maintain it transactionally.
-- Keep the same NULL predicate and CAST expression as the raw analytics SQL.
DELETE FROM task_hourly_starts;

INSERT INTO task_hourly_starts (task_id, member_id, date, hour, starts)
SELECT task_id, member_id, date,
       CAST(substr(timestamp_start, 12, 2) AS INTEGER), COUNT(*)
FROM task_sheet_rows
WHERE timestamp_start IS NOT NULL
GROUP BY task_id, member_id, date, CAST(substr(timestamp_start, 12, 2) AS INTEGER);

CREATE TRIGGER IF NOT EXISTS trg_sheet_hourly_insert
AFTER INSERT ON task_sheet_rows
WHEN NEW.timestamp_start IS NOT NULL
BEGIN
  INSERT INTO task_hourly_starts (task_id, member_id, date, hour, starts)
  VALUES (NEW.task_id, NEW.member_id, NEW.date,
          CAST(substr(NEW.timestamp_start, 12, 2) AS INTEGER), 1)
  ON CONFLICT (task_id, member_id, date, hour)
  DO UPDATE SET starts = starts + 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_sheet_hourly_delete
AFTER DELETE ON task_sheet_rows
WHEN OLD.timestamp_start IS NOT NULL
BEGIN
  UPDATE task_hourly_starts SET starts = starts - 1
  WHERE task_id = OLD.task_id AND member_id = OLD.member_id AND date = OLD.date
    AND hour = CAST(substr(OLD.timestamp_start, 12, 2) AS INTEGER);
  DELETE FROM task_hourly_starts
  WHERE task_id = OLD.task_id AND member_id = OLD.member_id AND date = OLD.date
    AND hour = CAST(substr(OLD.timestamp_start, 12, 2) AS INTEGER)
    AND starts <= 0;
END;

-- An UPDATE may move a legacy timestamp from hour 0 to its parsed hour, or
-- change any grouping key. Two guarded triggers handle NULL on either side.
CREATE TRIGGER IF NOT EXISTS trg_sheet_hourly_update_old
AFTER UPDATE OF task_id, member_id, date, timestamp_start ON task_sheet_rows
WHEN OLD.timestamp_start IS NOT NULL AND (
  OLD.task_id IS NOT NEW.task_id OR OLD.member_id IS NOT NEW.member_id
  OR OLD.date IS NOT NEW.date OR OLD.timestamp_start IS NOT NEW.timestamp_start
)
BEGIN
  UPDATE task_hourly_starts SET starts = starts - 1
  WHERE task_id = OLD.task_id AND member_id = OLD.member_id AND date = OLD.date
    AND hour = CAST(substr(OLD.timestamp_start, 12, 2) AS INTEGER);
  DELETE FROM task_hourly_starts
  WHERE task_id = OLD.task_id AND member_id = OLD.member_id AND date = OLD.date
    AND hour = CAST(substr(OLD.timestamp_start, 12, 2) AS INTEGER)
    AND starts <= 0;
END;

CREATE TRIGGER IF NOT EXISTS trg_sheet_hourly_update_new
AFTER UPDATE OF task_id, member_id, date, timestamp_start ON task_sheet_rows
WHEN NEW.timestamp_start IS NOT NULL AND (
  OLD.task_id IS NOT NEW.task_id OR OLD.member_id IS NOT NEW.member_id
  OR OLD.date IS NOT NEW.date OR OLD.timestamp_start IS NOT NEW.timestamp_start
)
BEGIN
  INSERT INTO task_hourly_starts (task_id, member_id, date, hour, starts)
  VALUES (NEW.task_id, NEW.member_id, NEW.date,
          CAST(substr(NEW.timestamp_start, 12, 2) AS INTEGER), 1)
  ON CONFLICT (task_id, member_id, date, hour)
  DO UPDATE SET starts = starts + 1;
END;
