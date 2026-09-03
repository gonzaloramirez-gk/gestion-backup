-- Entregas de iniciativas (050) — una fila por ENTREGA de tarea.
--
-- Espejo local de la RPC public.get_initiative_task_times(p_schema_id):
-- event_id es el id estable de la RPC → PRIMARY KEY para upsert idempotente.
-- duration_seconds se guarda YA parseado a REAL (la RPC lo trae como STRING
-- numérico; el parseo ocurre en el borde, ver parseDurationSeconds en
-- lib/domain/seguimiento.ts). submitted_at se guarda ISO UTC tal cual; la
-- partición de "el día" es art_date (YYYY-MM-DD derivado de submitted_at en
-- zona ART con toArgDate — el submitted_date de la RPC se IGNORA siempre).
CREATE TABLE initiative_deliveries (
  event_id INTEGER PRIMARY KEY,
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
  activity TEXT
);
CREATE INDEX idx_initiative_deliveries_schema_date ON initiative_deliveries(schema_id, art_date);
CREATE INDEX idx_initiative_deliveries_user_date ON initiative_deliveries(rpc_username, art_date);
