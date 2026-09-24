-- 085_initiatives_config.sql — gestión de iniciativas de plataforma (2026-09-24).
--
-- POR QUÉ: las iniciativas Supabase (catálogo `initiatives`, 049) no tenían
-- superficie de gestión — ni máximo tolerable por tarea (la tolerancia de
-- plataforma era la constante SUPABASE_MAX_GAP_TOLERANCE_SECONDS = 120, W-3)
-- ni archivado (solo las planillas de `tasks` se podían editar/archivar).
--
-- QUÉ:
-- - `max_gap_tolerance_seconds` (INTEGER NOT NULL, DEFAULT 120): base del
--   modelo de exceso para esa iniciativa (cada pieza < 10 min aporta
--   `max(0, pieza − este valor)`). El DEFAULT es SOLO backstop de DDL para las
--   filas existentes y los inserts que no lo setean (igual que la 081); la
--   edición lo exige vía `assertMaxGapToleranceSeconds` (sin default
--   silencioso en la UI).
-- - `archived_at` (TEXT NULL): ISO de archivado; NULL = activa. FLAG
--   reversible, nunca DELETE: el historial (`initiative_deliveries`,
--   agregados 077/084, buckets 082) se conserva intacto y el sync saltea las
--   archivadas. Espejo de `tasks.archived_at` (048).
--
-- `upsertInitiative` solo pisa name/updated_at en conflicto (first-wins
-- intacto): un sync NUNCA resetea la tolerancia ni desarchiva.
--
-- Idempotencia: el runner saltea la migración ya aplicada (schema_migrations),
-- así que los ALTER no llevan IF NOT EXISTS (SQLite no lo soporta; mismo
-- patrón que 029/066/081).
ALTER TABLE initiatives ADD COLUMN max_gap_tolerance_seconds INTEGER NOT NULL DEFAULT 120;

ALTER TABLE initiatives ADD COLUMN archived_at TEXT;
