-- Rollback de 121_ausencias_meta.sql.
-- Solo dropea las dos tablas nuevas: no toca `people` ni ninguna existente.
DROP INDEX IF EXISTS idx_ausencias_meta_unpublished;
DROP INDEX IF EXISTS idx_ausencias_meta_batch;
DROP INDEX IF EXISTS idx_ausencias_meta_person;
DROP TABLE IF EXISTS ausencias_meta;
DROP INDEX IF EXISTS idx_ppl_person;
DROP TABLE IF EXISTS person_platform_links;
