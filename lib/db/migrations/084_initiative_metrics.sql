-- 084_initiative_metrics.sql — métricas por iniciativa/usuario (DDL ONLY).
--
-- POR QUÉ (rework-baches, 2026-09-23): las vistas de supervisión NO deben
-- agregar histórico al render (M1.3: 0 agregaciones por request). El worker
-- precomputa por iniciativa y usuario las tareas hechas, el promedio de tiempo
-- por tarea y el promedio de bache, en UN batch de upsert por sync (M1.1), y
-- las vistas leen la fila persistida.
--
-- `initiative_user_metrics` es descartable y auto-sanable: se recomputa entera
-- en cada sync (M3.2), así que no hay UPDATE incremental ni backfill
-- histórico. PK (initiative_id, user_key) = clave del upsert; `source`
-- ('sheet' | 'supabase') registra de dónde salió la fila (O3: promedios sobre
-- histórico completo desde los agregados diarios).
--
-- `initiative_daily_gap_stats` es el agregado diario de bache de Supabase,
-- colgado de `recomputeDeliveryDaily` (misma carga de filas crudas), espejo de
-- `initiative_delivery_daily` (077): PK (art_date, schema_id, rpc_username),
-- con `rpc_username` NORMALIZADO por la misma clave JS que el read path.
--
-- DDL ONLY — igual que 077: la población es un backfill JS idempotente del boot
-- (no un INSERT acá), porque el runner solo ejecuta `.sql` y el fold debe
-- compartir la normalización de claves con el read path. La mantención en vivo
-- va en la fase de worker.
--
-- WITHOUT ROWID: ambas tablas se leen por PK seek, así que el b-tree rowid
-- implícito sería peso muerto en cada escritura.
CREATE TABLE IF NOT EXISTS initiative_user_metrics (
  initiative_id    TEXT    NOT NULL,
  user_key         TEXT    NOT NULL,
  source           TEXT    NOT NULL,
  tasks_done       INTEGER NOT NULL,
  sum_task_seconds INTEGER NOT NULL,
  avg_task_seconds REAL    NOT NULL,
  bache_seconds    INTEGER NOT NULL,
  bache_days       INTEGER NOT NULL,
  avg_bache_seconds REAL   NOT NULL,
  computed_at      TEXT    NOT NULL,
  PRIMARY KEY (initiative_id, user_key)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS initiative_daily_gap_stats (
  art_date       TEXT    NOT NULL,
  schema_id      TEXT    NOT NULL,
  rpc_username   TEXT    NOT NULL,
  bache_seconds  INTEGER NOT NULL,
  bache_count    INTEGER NOT NULL,
  computed_at    TEXT    NOT NULL,
  PRIMARY KEY (art_date, schema_id, rpc_username)
) WITHOUT ROWID;
