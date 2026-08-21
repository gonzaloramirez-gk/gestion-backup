-- Reuniones de Google Calendar (solo lectura) — google-calendar-meetings Fase 2.
-- Cada fila es un evento confirmado del día de una persona con calendario vinculado.
CREATE TABLE person_meetings (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  google_event_id TEXT NOT NULL,
  title TEXT,
  start TEXT NOT NULL,
  end TEXT NOT NULL,
  date_art TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'confirmed',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (person_id, google_event_id)
);
CREATE INDEX idx_person_meetings_person_date ON person_meetings (person_id, date_art);
