-- Rollback 117: drop the apercibimientos (reprimands) registry.
DROP INDEX IF EXISTS idx_reprimands_person_date;
DROP TABLE IF EXISTS reprimands;
