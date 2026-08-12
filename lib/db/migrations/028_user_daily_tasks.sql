-- 028_user_daily_tasks.sql — tareas diarias + login con Google Workspace.
--
-- Tres piezas nuevas al lado del módulo de tareas de planilla (no lo
-- reemplaza):
--   1. Identidad Google en `people` (columnas NULLables + índices UNIQUE
--      separados: SQLite prohíbe UNIQUE inline en ALTER TABLE ADD COLUMN,
--      y un índice UNIQUE sobre columna nullable admite muchos NULLs).
--   2. Banco de tareas + asignaciones por día + eventos de apertura
--      (tracking 100% pasivo: no hay estados, solo "abrió / no abrió").
--   3. login_logs: registro de cada intento de login de persona con su
--      resultado (matched=0 = sin emparejar → alerta de supervisor).

-- ─── Identidad Google en people ───────────────────────────────────────────
ALTER TABLE people ADD COLUMN google_sub TEXT;
ALTER TABLE people ADD COLUMN google_email TEXT;
ALTER TABLE people ADD COLUMN email_verified INTEGER;
ALTER TABLE people ADD COLUMN given_name TEXT;
ALTER TABLE people ADD COLUMN family_name TEXT;
ALTER TABLE people ADD COLUMN picture TEXT;
ALTER TABLE people ADD COLUMN hd TEXT;
ALTER TABLE people ADD COLUMN locale TEXT;

CREATE UNIQUE INDEX idx_people_google_sub ON people (google_sub);
CREATE UNIQUE INDEX idx_people_google_email ON people (google_email);

-- ─── Banco de tareas diarias ──────────────────────────────────────────────
-- scope: 'shared' (cualquier supervisor la ve/edita) o 'private' (solo
-- created_by). created_by es el usuario (users.id) que la creó.
CREATE TABLE task_bank (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  link TEXT NOT NULL,
  description TEXT,
  scope TEXT NOT NULL CHECK (scope IN ('shared', 'private')),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- ─── Asignaciones por persona y día ───────────────────────────────────────
-- UNIQUE (task_id, person_id, assign_date): una persona no recibe dos veces
-- la misma tarea el mismo día. link_snapshot congela el link vigente al
-- momento de asignar (si el banco cambia después, el usuario sigue viendo el
-- original y el resumen marca la diferencia).
CREATE TABLE task_assignments (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES task_bank(id),
  person_id TEXT NOT NULL REFERENCES people(id),
  assign_date TEXT NOT NULL,
  assigned_by TEXT NOT NULL REFERENCES users(id),
  link_snapshot TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (task_id, person_id, assign_date)
);

-- ─── Eventos de apertura (tracking pasivo) ────────────────────────────────
CREATE TABLE task_open_events (
  id TEXT PRIMARY KEY,
  assignment_id TEXT NOT NULL REFERENCES task_assignments(id),
  opened_at TEXT NOT NULL,
  ip TEXT,
  user_agent TEXT
);

-- ─── Registro de logins de persona ────────────────────────────────────────
-- matched=0: el email/nombre no emparejó con ningún people → el usuario
-- entra con estado vacío y el supervisor lo ve en la lista "Sin emparejar".
CREATE TABLE login_logs (
  id TEXT PRIMARY KEY,
  person_id TEXT REFERENCES people(id),
  email TEXT NOT NULL,
  logged_in_at TEXT NOT NULL,
  ip TEXT,
  location TEXT,
  user_agent TEXT,
  matched INTEGER NOT NULL
);

-- ─── Índices de consultas calientes ───────────────────────────────────────
CREATE INDEX idx_assign_date ON task_assignments (assign_date);
CREATE INDEX idx_assign_person_date ON task_assignments (person_id, assign_date);
CREATE INDEX idx_open_assignment ON task_open_events (assignment_id, opened_at);
CREATE INDEX idx_login_person ON login_logs (person_id, logged_in_at);
