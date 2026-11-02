-- 112: tablas del wordle (feature `port-wordle-tracker`).
--
-- El juego comparte la DB del tracker (misma conexión, tablas propias). Antes
-- el schema se creaba SOLO en runtime con `ensureWordleSchema` (lib/wordle/store.ts),
-- así que no quedaba en el ledger `schema_migrations`: sin registro, sin
-- revisión y sin rollback. Esta migración lo formaliza.
--
-- IMPORTANTE: este DDL es el ESPEJO de `ensureWordleSchema`. Si cambia uno,
-- cambia el otro: `tests/wordle-migration.test.ts` compara ambos esquemas y
-- falla si divergen. El runtime sigue llamando `ensureWordleSchema` como red de
-- seguridad idempotente; esta migración es la fuente de verdad del deploy.
--
-- Rollback: lib/db/rollback/112_wordle.down.sql.
CREATE TABLE IF NOT EXISTS attempts (
  email TEXT, play_date TEXT, guesses_json TEXT, attempts_used INTEGER,
  won INTEGER, score INTEGER, hint_used INTEGER NOT NULL DEFAULT 0, created_at TEXT,
  PRIMARY KEY(email, play_date)
);

CREATE TABLE IF NOT EXISTS daily_words (
  play_date TEXT PRIMARY KEY, word TEXT NOT NULL, hint TEXT
);

CREATE TABLE IF NOT EXISTS hints (
  email TEXT, play_date TEXT, created_at TEXT, PRIMARY KEY(email, play_date)
);

CREATE TABLE IF NOT EXISTS plays (
  email TEXT, play_date TEXT, guesses_json TEXT, updated_at TEXT,
  PRIMARY KEY(email, play_date)
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT, play_date TEXT,
  type TEXT, detail_json TEXT, created_at TEXT
);

CREATE TABLE IF NOT EXISTS players (email TEXT PRIMARY KEY, created_at TEXT);

CREATE TABLE IF NOT EXISTS league_meta (key TEXT PRIMARY KEY, value TEXT);
