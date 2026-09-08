-- 059: candidatos MANUALES de guaridas — para armar el tablero sin esperar
-- (o sin usar) la encuesta de Slack. Mismo formato de elección que las
-- reacciones; el merge con las reacciones deduplica por persona (gana la
-- reacción de Slack si existe).
CREATE TABLE weekend_manual_candidates (
  id TEXT PRIMARY KEY,
  celula TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES people(id),
  day_choice TEXT NOT NULL CHECK (day_choice IN ('both','saturday','sunday','none')),
  created_by TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(celula, person_id)
);
CREATE INDEX IF NOT EXISTS idx_weekend_manual_candidates_celula ON weekend_manual_candidates(celula);
