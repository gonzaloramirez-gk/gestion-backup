-- 058: guaridas de finde — encuesta de disponibilidad de Slack, reacciones
-- categorizadas, asignaciones reales del finde y quota por fecha.
--
-- El worker escanea los canales de célula los VIERNES (09:00–17:00 ART),
-- encuentra la encuesta publicada el MIÉRCOLES (texto con ≥3 de los 4
-- círculos del legend), lee las reacciones y las categoriza por usuario:
--   large_green_circle  → both      (Sábado y Domingo)
--   large_orange_circle → sunday    (Domingo solamente)
--   large_yellow_circle → saturday  (Sábado solamente)
--   large_red_circle    → none      (Ningún día)
-- Los datos alimentan la futura vista /guaridas (Fase B); los colores de
-- sugerencia salen de weekend_assignments (quién TRABAJÓ el finde pasado),
-- no de las encuestas.

-- Encuesta detectada por canal: una fila por (channel_id, message_ts) — el
-- upsert del scan es idempotente. saturday_date/sunday_date son best-effort
-- parseados del texto (null = editable después); raw_text SIEMPRE se guarda.
CREATE TABLE weekend_polls (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  message_ts TEXT NOT NULL,
  saturday_date TEXT,
  sunday_date TEXT,
  raw_text TEXT NOT NULL,
  scanned_at TEXT NOT NULL,
  UNIQUE(channel_id, message_ts)
);
CREATE INDEX IF NOT EXISTS idx_weekend_polls_channel ON weekend_polls(channel_id);

-- Reacciones categorizadas por usuario: una fila por (poll, slack_user).
-- person_id NULL = usuario sin vincular (email sin match + sin vínculo
-- manual). Elecciones múltiples del mismo usuario → day_choice = la de mayor
-- prioridad (both > saturday > sunday > none) + conflict = 1.
CREATE TABLE weekend_poll_reactions (
  id TEXT PRIMARY KEY,
  poll_id TEXT NOT NULL REFERENCES weekend_polls(id),
  slack_user_id TEXT NOT NULL,
  person_id TEXT REFERENCES people(id),
  day_choice TEXT NOT NULL CHECK (day_choice IN ('both','saturday','sunday','none','conflict')),
  conflict INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE(poll_id, slack_user_id)
);
CREATE INDEX IF NOT EXISTS idx_weekend_poll_reactions_person ON weekend_poll_reactions(person_id);

-- Asignaciones REALES del finde (fuente de verdad de "trabajó el finde
-- pasado" — colores de sugerencia de /guaridas). UNIQUE(date, person_id):
-- marcar dos veces el mismo (fecha, persona) no duplica la fila.
CREATE TABLE weekend_assignments (
  id TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES people(id),
  created_by TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(date, person_id)
);
CREATE INDEX IF NOT EXISTS idx_weekend_assignments_date ON weekend_assignments(date);
CREATE INDEX IF NOT EXISTS idx_weekend_assignments_person ON weekend_assignments(person_id);

-- Cupo (slots de guarida) por fecha — dinámico, UNA fila por día con cupo
-- definido (fechas sin fila usan el default de la UI).
CREATE TABLE weekend_quotas (
  date TEXT PRIMARY KEY,
  slots INTEGER NOT NULL
);

-- Mapa célula → canal de Slack donde se publica la encuesta (lo mantiene la
-- PM; el scan lo recorre completo cada viernes).
CREATE TABLE weekend_channels (
  celula TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Vínculo manual slack_user_id → persona (fallback del matching por email de
-- users.info). Igual que rpc_person_links (053): no toca people.google_email.
CREATE TABLE slack_person_links (
  slack_user_id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL REFERENCES people(id),
  created_by TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_slack_person_links_person ON slack_person_links(person_id);
