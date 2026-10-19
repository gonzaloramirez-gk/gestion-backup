-- 111: las justificaciones de INGRESO TARDÍO no llevan tipo — solo motivo.
-- (La inasistencia sigue con tipo predefinido + motivo; el tardío, únicamente
-- texto libre, porque "por qué llegó tarde" no encaja en la lista de tipos.)
--
-- `justification_type` pasa a ser NULLABLE. SQLite no permite quitar un NOT
-- NULL con ALTER, así que se reconstruye la tabla (12-step): CREATE nueva →
-- copiar → DROP → RENAME → recrear índices. El runner envuelve la migración en
-- una transacción, así que el swap es atómico. No hay FKs entrantes/salientes
-- en esta tabla.
CREATE TABLE attendance_justifications_new (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  date TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'absence' CHECK (kind IN ('absence', 'late')),
  justification_type TEXT,
  motive TEXT NOT NULL,
  author_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'voided')),
  created_at TEXT NOT NULL,
  voided_at TEXT
);

INSERT INTO attendance_justifications_new
  (id, user_id, member_id, date, kind, justification_type, motive, author_user_id, status, created_at, voided_at)
SELECT id, user_id, member_id, date, kind, justification_type, motive, author_user_id, status, created_at, voided_at
FROM attendance_justifications;

DROP TABLE attendance_justifications;

ALTER TABLE attendance_justifications_new RENAME TO attendance_justifications;

CREATE INDEX IF NOT EXISTS idx_attendance_justifications_lookup
  ON attendance_justifications (user_id, member_id, date);

CREATE INDEX IF NOT EXISTS idx_attendance_justifications_user_date
  ON attendance_justifications (user_id, date, status);

CREATE INDEX IF NOT EXISTS idx_attendance_justifications_member_kind
  ON attendance_justifications (member_id, date, kind, status);
