-- Rollback 118: quita edición/baja lógica de apercibimientos.
DROP INDEX IF EXISTS idx_reprimands_person_active;
ALTER TABLE reprimands DROP COLUMN deleted_by;
ALTER TABLE reprimands DROP COLUMN deleted_at;
ALTER TABLE reprimands DROP COLUMN updated_at;
