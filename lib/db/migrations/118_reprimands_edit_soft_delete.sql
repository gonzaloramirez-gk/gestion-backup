-- 118: edición + baja lógica de apercibimientos (feature `apercibimientos`).
--
-- Un apercibimiento cargado por error se EDITA (fecha/motivo) o se da de baja
-- de forma LÓGICA: la fila nunca se borra, queda con `deleted_at` + `deleted_by`
-- para auditoría y desaparece de las listas. `created_at` es inmutable;
-- `updated_at` se mueve en cada edición (y en la baja).
--
-- Rollback: lib/db/rollback/118_reprimands_edit_soft_delete.down.sql.
ALTER TABLE reprimands ADD COLUMN updated_at TEXT;
ALTER TABLE reprimands ADD COLUMN deleted_at TEXT;
ALTER TABLE reprimands ADD COLUMN deleted_by TEXT;

UPDATE reprimands SET updated_at = created_at WHERE updated_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_reprimands_person_active
  ON reprimands (person_id, date) WHERE deleted_at IS NULL;
