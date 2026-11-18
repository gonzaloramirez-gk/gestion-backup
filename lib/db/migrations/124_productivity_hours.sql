-- 124: horas de productividad (spec S1, S2, S12, S14).
--
-- Un usuario habilitado declara un intervalo de "horas de productividad": el
-- motor de baches lo trata como un bloque ocupado (igual que una reunion de
-- Calendar), nunca como trabajo efectivo. El intervalo es INMUTABLE: se abre
-- una fila, se cierra con `ended_at` + `closed_reason`, y anularlo es
-- `voided_at`. Una re-activacion es una fila NUEVA.
--
-- `productivity_hours_members` es la lista que administra el project manager:
-- el email corporativo es la clave operativa y `person_id` se resuelve al dar
-- de alta. Dar de baja NO borra: setea `revoked_at`, y el indice unico parcial
-- garantiza una sola fila ACTIVA por email.
--
-- Solo puede haber UN intervalo abierto por persona: lo garantiza el indice
-- unico parcial, no solo la app (doble click / dos pestanas).
--
-- El intervalo no cruza la medianoche: se cierra a las 23:59:59 ART del dia de
-- `started_date` con `closed_reason='auto_day_end'`.
--
-- Rollback: lib/db/rollback/124_productivity_hours.down.sql.
CREATE TABLE IF NOT EXISTS productivity_hours_members (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  person_id TEXT,
  added_by_user_id TEXT NOT NULL,
  added_at TEXT NOT NULL,
  revoked_by_user_id TEXT,
  revoked_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_productivity_hours_members_active_email
  ON productivity_hours_members (lower(email)) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_productivity_hours_members_person
  ON productivity_hours_members (person_id);

CREATE TABLE IF NOT EXISTS productivity_hours (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL,
  started_date TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  closed_reason TEXT,
  source TEXT NOT NULL DEFAULT 'self',
  created_by_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  voided_at TEXT,
  CHECK (ended_at IS NULL OR ended_at > started_at),
  CHECK (closed_reason IS NULL OR closed_reason IN ('user', 'auto_day_end', 'revoked', 'auto_stale')),
  CHECK (source IN ('self', 'supervisor', 'pm'))
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_productivity_hours_open_person
  ON productivity_hours (person_id) WHERE ended_at IS NULL AND voided_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_productivity_hours_person_date
  ON productivity_hours (person_id, started_date);
