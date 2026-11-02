-- Rollback de la migración 112 (tablas del wordle).
--
-- NO está en lib/db/migrations/: el runner aplica TODO `.sql` de esa carpeta en
-- orden alfabético, así que un `down` ahí se ejecutaría como migración.
--
-- Uso manual contra la DB destino (Turso o el archivo local):
--   turso db shell <db> < lib/db/rollback/112_wordle.down.sql
--   sqlite3 data/tracker.db < lib/db/rollback/112_wordle.down.sql
--
-- Después, borrar la fila del ledger para que un futuro deploy pueda volver a
-- aplicar la 112:
--   DELETE FROM schema_migrations WHERE version = '112_wordle.sql';
--
-- OJO: esto borra partidas, rankings y palabras cargadas. El rollback del
-- DEPLOY (revertir el merge) NO necesita este script: alcanza con revertir el
-- commit, porque sin la ruta /wordle nadie vuelve a crear ni escribir estas
-- tablas. Usalo solo si querés limpiar la DB.
DROP TABLE IF EXISTS league_meta;
DROP TABLE IF EXISTS players;
DROP TABLE IF EXISTS events;
DROP TABLE IF EXISTS plays;
DROP TABLE IF EXISTS hints;
DROP TABLE IF EXISTS daily_words;
DROP TABLE IF EXISTS attempts;
