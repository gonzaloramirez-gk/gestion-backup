-- 110: discriminador de tipo en las justificaciones de asistencia.
--
-- Migration 109 modeló SOLO la inasistencia (kind implícito). Ahora la misma
-- tabla justifica también el INGRESO TARDÍO: `kind='absence'` (persona que no
-- ingresó) o `kind='late'` (primer ingreso después del umbral). Un (member,
-- fecha) puede tener a lo sumo UNA activa por kind; la unicidad la garantiza
-- el repo (void de la previa + insert), no un índice parcial.
--
-- DEFAULT 'absence' backfillea las filas ya existentes sin tocar su semántica.
ALTER TABLE attendance_justifications ADD COLUMN kind TEXT NOT NULL DEFAULT 'absence';

CREATE INDEX IF NOT EXISTS idx_attendance_justifications_member_kind
  ON attendance_justifications (member_id, date, kind, status);
