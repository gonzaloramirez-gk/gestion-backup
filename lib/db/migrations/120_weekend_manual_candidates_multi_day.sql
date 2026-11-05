-- 120: candidatos manuales con ventana multi-día.
--
-- `weekend_manual_candidates.day_choice` solo aceptaba both/saturday/sunday/
-- none, así que no se podía cargar a mano a alguien para el lunes o el martes
-- de la encuesta multi-día (pedido Meli 2026-11-04: sáb 7 → mar 10) cuando la
-- reacción de Slack todavía no está escaneada.
-- SQLite no permite ALTER de un CHECK: se reconstruye la tabla (mismo patrón
-- que 093/119) agregando 'friday', 'monday' y 'tuesday'.
CREATE TABLE weekend_manual_candidates_new (
  id TEXT PRIMARY KEY,
  celula TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES people(id),
  day_choice TEXT NOT NULL CHECK (day_choice IN ('both','saturday','sunday','none','friday','monday','tuesday')),
  created_by TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(celula, person_id)
);

INSERT INTO weekend_manual_candidates_new (
  id, celula, person_id, day_choice, created_by, created_at
)
SELECT id, celula, person_id, day_choice, created_by, created_at
FROM weekend_manual_candidates;

DROP TABLE weekend_manual_candidates;

ALTER TABLE weekend_manual_candidates_new RENAME TO weekend_manual_candidates;

CREATE INDEX IF NOT EXISTS idx_weekend_manual_candidates_celula ON weekend_manual_candidates(celula);
