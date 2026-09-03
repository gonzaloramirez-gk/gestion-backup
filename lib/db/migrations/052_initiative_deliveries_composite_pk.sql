-- PK compuesta en entregas (052) — NUEVA, no toca 049/050/051 (ya aplicadas).
--
-- El `event_id` de la RPC es único POR INICIATIVA, no global: dos iniciativas
-- distintas pueden traer el mismo `event_id`. Con el `PRIMARY KEY (event_id)`
-- de la 050, el sync de una iniciativa pisaría la fila de otra. Se rebuilda
-- (SQLite estándar: tabla nueva + copia + drop + rename) con
-- `PRIMARY KEY (schema_id, event_id)` — mismas columnas — y se recrean los
-- tres índices existentes (050: (schema_id, art_date) y (rpc_username,
-- art_date); 051: (art_date, schema_id)). El `DROP TABLE` suelta los índices
-- viejos con la tabla, por eso se recrean después del rename.
CREATE TABLE initiative_deliveries_new (
  event_id INTEGER NOT NULL,
  schema_id TEXT NOT NULL REFERENCES initiatives(schema_id),
  task_id TEXT NOT NULL,
  rpc_user_id TEXT,
  rpc_username TEXT NOT NULL,
  rpc_full_name TEXT,
  task_type TEXT,
  submitted_at TEXT NOT NULL,
  art_date TEXT NOT NULL,
  duration_seconds REAL NOT NULL,
  attempt_number INTEGER NOT NULL DEFAULT 1,
  team_owner TEXT,
  bu TEXT,
  track TEXT,
  activity TEXT,
  PRIMARY KEY (schema_id, event_id)
);

INSERT INTO initiative_deliveries_new (
  event_id, schema_id, task_id, rpc_user_id, rpc_username, rpc_full_name, task_type,
  submitted_at, art_date, duration_seconds, attempt_number, team_owner, bu, track, activity
)
SELECT
  event_id, schema_id, task_id, rpc_user_id, rpc_username, rpc_full_name, task_type,
  submitted_at, art_date, duration_seconds, attempt_number, team_owner, bu, track, activity
FROM initiative_deliveries;

DROP TABLE initiative_deliveries;

ALTER TABLE initiative_deliveries_new RENAME TO initiative_deliveries;

CREATE INDEX IF NOT EXISTS idx_initiative_deliveries_schema_date ON initiative_deliveries(schema_id, art_date);
CREATE INDEX IF NOT EXISTS idx_initiative_deliveries_user_date ON initiative_deliveries(rpc_username, art_date);
CREATE INDEX IF NOT EXISTS idx_initiative_deliveries_art_date ON initiative_deliveries(art_date, schema_id);
