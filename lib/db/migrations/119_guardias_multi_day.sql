-- 119: ventana multi-día de guardias (pedido Meli: sáb 7, dom 8, lun 9, mar 10
-- de noviembre 2026, 9 a 13 hs).
--
-- 1) `weekend_polls.days_json`: lista ISO COMPLETA de días de la encuesta
--    (2..5). `extra_date` (093) solo podía guardar UN día extra, así que una
--    encuesta con lunes Y martes perdía uno. NULL = finde normal (compat).
-- 2) `weekend_poll_reactions.day_choice`: SQLite no permite ALTER de un CHECK,
--    se reconstruye la tabla agregando 'tuesday' (mismo patrón que 093).
ALTER TABLE weekend_polls ADD COLUMN days_json TEXT;

CREATE TABLE weekend_poll_reactions_new (
  id TEXT PRIMARY KEY,
  poll_id TEXT NOT NULL REFERENCES weekend_polls(id),
  slack_user_id TEXT NOT NULL,
  person_id TEXT REFERENCES people(id),
  day_choice TEXT NOT NULL CHECK (day_choice IN ('both','saturday','sunday','none','conflict','friday','monday','tuesday')),
  conflict INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  available_days TEXT,
  UNIQUE(poll_id, slack_user_id)
);

INSERT INTO weekend_poll_reactions_new (
  id, poll_id, slack_user_id, person_id, day_choice, conflict, created_at, available_days
)
SELECT id, poll_id, slack_user_id, person_id, day_choice, conflict, created_at, available_days
FROM weekend_poll_reactions;

DROP TABLE weekend_poll_reactions;

ALTER TABLE weekend_poll_reactions_new RENAME TO weekend_poll_reactions;

CREATE INDEX IF NOT EXISTS idx_weekend_poll_reactions_person ON weekend_poll_reactions(person_id);
