-- 113: carga manual de tareas no trackeadas (feature `carga-manual-tareas`).
--
-- Dos tablas:
--
--   manual_load_profiles — qué iniciativas puede cargar cada persona. Tener
--   fila ES el permiso (no hay flag aparte que se pueda desincronizar).
--   `team_owner` vive ACÁ y no en la iniciativa porque es POR PERSONA: marina
--   y nicole comparten bu/track/activity (AURORA / Claims_Sellers /
--   regular_tag) pero tienen team_owner distinto (CI vs Shipping).
--
--   manual_task_loads — la carga del día. UN registro por persona, día ART e
--   iniciativa: el doble submit (o la corrección del mismo día) actualiza, no
--   duplica. El outbox hacia Google Sheets vive en la MISMA fila
--   (sync_status / sheet_row / attempts): a esta escala no justifica una tabla
--   aparte, y separarlo obligaría a un JOIN en el drain.
--
-- `client_event_id` es la clave de idempotencia nativa de la hoja `Events`
-- (columna B): antes de reescribir una fila se reubica por ese UUID, nunca por
-- el `sheet_row` cacheado — el otro sistema que escribe esa hoja puede
-- compactar o reordenar filas.
--
-- Rollback: lib/db/rollback/113_manual_task_loads.down.sql.
CREATE TABLE IF NOT EXISTS manual_load_profiles (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL,
  team_owner TEXT NOT NULL,
  bu TEXT NOT NULL,
  track TEXT NOT NULL,
  activity TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  UNIQUE(person_id, bu, track, activity)
);

CREATE INDEX IF NOT EXISTS idx_manual_load_profiles_person
  ON manual_load_profiles(person_id);

CREATE TABLE IF NOT EXISTS manual_task_loads (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL,
  client_event_id TEXT NOT NULL UNIQUE,
  work_date TEXT NOT NULL,
  team_owner TEXT NOT NULL,
  bu TEXT NOT NULL,
  track TEXT NOT NULL,
  activity TEXT NOT NULL,
  quantity INTEGER NOT NULL,
  found INTEGER,
  not_found INTEGER,
  hard_match INTEGER,
  soft_match INTEGER,
  no_match INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  sync_status TEXT NOT NULL DEFAULT 'pending',
  sync_started_at TEXT,
  sync_attempts INTEGER NOT NULL DEFAULT 0,
  sheet_row INTEGER,
  last_error TEXT,
  synced_at TEXT,
  UNIQUE(person_id, work_date, bu, track, activity)
);

CREATE INDEX IF NOT EXISTS idx_manual_task_loads_sync
  ON manual_task_loads(sync_status, updated_at);

CREATE INDEX IF NOT EXISTS idx_manual_task_loads_day
  ON manual_task_loads(work_date);
