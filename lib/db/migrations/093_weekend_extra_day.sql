-- 093: ventana de guardias por feriado — tercera fecha del poll + day_choice
-- ampliado ('friday'/'monday'). Aditiva: las filas viejas siguen válidas.
--
-- 1) `weekend_polls.extra_date`: tercera fecha best-effort parseada del texto
--    (viernes o lunes pegado al finde). NULL = finde normal de 2 días.
-- 2) `weekend_poll_reactions.day_choice`: SQLite no permite ALTER de un CHECK,
--    así que se reconstruye la tabla (mismo patrón que 073/052) agregando
--    'friday' y 'monday'. Se copian todas las columnas y filas y se recrea el
--    índice. El runner saltea versiones ya aplicadas: una segunda corrida es
--    no-op.
--
-- Nota de numeración: el plan mencionaba `069_weekend_extra_day.sql`, pero 069
-- ya estaba tomado por `069_capa1_read_indexes.sql` (las migraciones llegan a
-- 092); se usa el siguiente número libre para preservar el orden cronológico.
ALTER TABLE weekend_polls ADD COLUMN extra_date TEXT;

CREATE TABLE weekend_poll_reactions_new (
  id TEXT PRIMARY KEY,
  poll_id TEXT NOT NULL REFERENCES weekend_polls(id),
  slack_user_id TEXT NOT NULL,
  person_id TEXT REFERENCES people(id),
  day_choice TEXT NOT NULL CHECK (day_choice IN ('both','saturday','sunday','none','conflict','friday','monday')),
  conflict INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE(poll_id, slack_user_id)
);

INSERT INTO weekend_poll_reactions_new (
  id, poll_id, slack_user_id, person_id, day_choice, conflict, created_at
)
SELECT id, poll_id, slack_user_id, person_id, day_choice, conflict, created_at
FROM weekend_poll_reactions;

DROP TABLE weekend_poll_reactions;

ALTER TABLE weekend_poll_reactions_new RENAME TO weekend_poll_reactions;

CREATE INDEX IF NOT EXISTS idx_weekend_poll_reactions_person ON weekend_poll_reactions(person_id);
