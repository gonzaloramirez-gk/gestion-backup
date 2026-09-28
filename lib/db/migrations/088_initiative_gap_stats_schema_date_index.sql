-- 088_initiative_gap_stats_schema_date_index.sql — índice de lectura por
-- iniciativa para el agregado diario de bache de Supabase.
--
-- POR QUÉ (auditoría de reads 2026-09-25): `listInitiativeDailyGapStats`
-- (repos/initiatives.ts) lee el histórico completo de UNA iniciativa:
--      WHERE schema_id = ? ORDER BY art_date, rpc_username
-- La PK de `initiative_daily_gap_stats` es (art_date, schema_id, rpc_username),
-- así que sin este índice el planner no puede resolver `schema_id = ?` por
-- seek: escanea toda la tabla (SCAN …) y después arma un TEMP B-TREE para el
-- ORDER BY. El índice (schema_id, art_date) convierte el filtro en un SEARCH
-- acotado a la iniciativa; el ORDER BY sigue el orden del índice para las
-- fechas y solo ordena el residuo por usuario.
--
-- Solo cambia el plan de acceso, nunca las filas devueltas: el SELECT/WHERE/
-- ORDER BY son idénticos (mismas filas, mismo orden).
--
-- Idempotent: IF NOT EXISTS es no-op si el índice ya existe.

CREATE INDEX IF NOT EXISTS idx_initiative_gap_stats_schema_date
  ON initiative_daily_gap_stats (schema_id, art_date);
