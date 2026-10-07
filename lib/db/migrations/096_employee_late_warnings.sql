-- No historical backfill. Arrival capture starts with deployed OAuth integration.
CREATE TABLE employee_warning_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO employee_warning_meta VALUES ('activated_at', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
CREATE TABLE employee_login_days (
  person_id TEXT NOT NULL REFERENCES people(id),
  local_date TEXT NOT NULL,
  week_start TEXT NOT NULL,
  first_at TEXT NOT NULL,
  login_log_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'counted', 'excluded', 'error')),
  reason TEXT,
  PRIMARY KEY (person_id, local_date)
);
CREATE INDEX employee_login_days_week ON employee_login_days(person_id, week_start, state);
CREATE TABLE employee_late_warning_logs (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL REFERENCES people(id),
  week_start TEXT NOT NULL,
  local_date TEXT NOT NULL,
  first_at TEXT NOT NULL,
  person_name TEXT NOT NULL,
  email TEXT,
  celula TEXT,
  weekly_count INTEGER NOT NULL CHECK (weekly_count = 3),
  message TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'uncertain')),
  error TEXT,
  channel TEXT,
  slack_ts TEXT,
  attempted_at TEXT,
  completed_at TEXT,
  UNIQUE (person_id, week_start)
);
CREATE INDEX employee_warning_logs_date ON employee_late_warning_logs(local_date);
