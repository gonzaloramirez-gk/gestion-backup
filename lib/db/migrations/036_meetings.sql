-- Google Calendar vinculación (refresh token cifrado) — google-calendar-meetings Fase 1.
ALTER TABLE people ADD COLUMN google_refresh_token TEXT;
ALTER TABLE people ADD COLUMN google_calendar_linked_at TEXT;
