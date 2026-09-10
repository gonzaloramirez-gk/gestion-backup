-- 065: justificaciones de baches (spec V1 2026-09-10).
--
-- Un supervisor deja constancia de por qué un bache (ventana de tiempo
-- inactivo) tiene explicación: motivo libre + link opcional. El bache
-- justificado se pinta azul en vez de amarillo/rojo. Motivo/link son
-- INMUTABLES: anular marca status='voided' (queda registro) y una
-- re-justificación es una fila NUEVA, nunca un UPDATE.
CREATE TABLE IF NOT EXISTS gap_justifications (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  gap_date TEXT NOT NULL,
  window_from TEXT NOT NULL,
  window_to TEXT NOT NULL,
  minutes INTEGER NOT NULL,
  motive TEXT NOT NULL,
  link TEXT,
  author_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'voided')),
  created_at TEXT NOT NULL,
  voided_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_gap_justifications_lookup
  ON gap_justifications (task_id, member_id, gap_date);
