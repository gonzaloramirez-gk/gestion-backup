-- 070_tasks_sheet_csv_hash.sql — per-task CSV hash for the tick short-circuit (CAPA 1).
--
-- syncTaskSheet stores sha256(CSV) here on every successful full run. When
-- the next tick downloads byte-identical CSV (and the mapping inputs did not
-- change — any edit via updateTaskById/replaceTaskSheetMembers clears this
-- back to NULL), the tick skips the heavy SELECTs (dedupe + recompute) and
-- returns the same parsed summary. NULL = unknown → full path (first run
-- after this migration, or after a mapping edit).
ALTER TABLE tasks ADD COLUMN sheet_csv_hash TEXT;
