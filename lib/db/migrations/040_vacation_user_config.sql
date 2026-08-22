-- Vacation user config (040) — antigüedad + máximo de bloques por usuario
-- (member_id, D4). No hay fuente externa de antigüedad (regla confirmada):
-- supervisor/PM editan estos campos a mano dentro del módulo.
CREATE TABLE vacation_user_config (
  member_id TEXT PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
  seniority_years INTEGER NOT NULL DEFAULT 0,
  max_blocks INTEGER NOT NULL DEFAULT 2 CHECK (max_blocks BETWEEN 2 AND 3),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);