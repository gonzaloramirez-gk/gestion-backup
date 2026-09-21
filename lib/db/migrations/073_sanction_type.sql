-- 073_sanction_type.sql — widen time_off CHECK with `sanction` + composite index.
--
-- SQLite cannot ALTER a CHECK constraint: rebuild per the 052 pattern
-- (new table + copy + drop + rename). Preserves every column including
-- `user_id` (011) and all rows; widens `type` from 4 to 5 values.
-- The migration runner skips applied versions, so a second run is a no-op.
CREATE TABLE time_off_new (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('vacation', 'license', 'sickness', 'holiday', 'sanction')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  note TEXT,
  created_at TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT 'user-admin',
  CHECK (end_date >= start_date)
);

INSERT INTO time_off_new (
  id, member_id, start_date, end_date, type, status, note, created_at, user_id
)
SELECT
  id, member_id, start_date, end_date, type, status, note, created_at, user_id
FROM time_off;

DROP TABLE time_off;

ALTER TABLE time_off_new RENAME TO time_off;

CREATE INDEX IF NOT EXISTS idx_timeoff_member ON time_off (member_id);
CREATE INDEX IF NOT EXISTS idx_timeoff_start ON time_off (start_date);
CREATE INDEX IF NOT EXISTS idx_timeoff_user ON time_off (user_id);
CREATE INDEX IF NOT EXISTS idx_timeoff_member_dates ON time_off (member_id, start_date, end_date);
