-- Holidays cache (041) — tabla SQLite compartida entre instancias serverless
-- (D7): la API de feriados se consulta 1x/día y se persiste acá.
--   source: 'api' | 'override' | 'fallback'
--   holidays_cache_meta.last_fetch: ART ISO date de la última descarga.
CREATE TABLE holidays (
  date TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'feriado',
  source TEXT NOT NULL DEFAULT 'api'
);

CREATE TABLE holidays_cache_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);