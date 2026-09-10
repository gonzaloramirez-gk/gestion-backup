-- 066: justificaciones de baches Supabase — anclaje por persona.
--
-- Supabase (plataforma) no tiene member de planilla: la justificación ancla
-- a person_id (people.id) en vez de member_id. En esas filas member_id queda
-- "" para respetar el NOT NULL de la 065 (ya puede estar aplicada: no se
-- toca). Sheets sigue anclando por member_id con person_id NULL.
ALTER TABLE gap_justifications ADD COLUMN person_id TEXT NULL;
CREATE INDEX IF NOT EXISTS idx_gap_justifications_person_lookup
  ON gap_justifications (task_id, person_id, gap_date);
