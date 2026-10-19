-- 109: justificaciones de inasistencia (spec 2026-10).
--
-- Una fila por (member, fecha): la persona NO ingresó y el supervisor/PM deja
-- constancia del motivo. Tipo predefinido (reusa los tipos de time-off) +
-- texto libre. La presencia sigue viviendo SOLO en `attendance` (una fila =
-- entró); esto es capa aparte para no romper esa semántica.
--
-- Motivo/tipo son INMUTABLES: anular marca status='voided' (queda registro) y
-- una re-justificación es una fila NUEVA, nunca un UPDATE — mismo contrato que
-- gap_justifications (migration 065).
CREATE TABLE IF NOT EXISTS attendance_justifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  date TEXT NOT NULL,
  justification_type TEXT NOT NULL,
  motive TEXT NOT NULL,
  author_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'voided')),
  created_at TEXT NOT NULL,
  voided_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_attendance_justifications_lookup
  ON attendance_justifications (user_id, member_id, date);

CREATE INDEX IF NOT EXISTS idx_attendance_justifications_user_date
  ON attendance_justifications (user_id, date, status);
