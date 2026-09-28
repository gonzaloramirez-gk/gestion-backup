-- 081_tasks_max_gap_tolerance.sql — máximo tolerable de inactividad por tarea.
--
-- POR QUÉ (rework-baches, 2026-09-23): el régimen de baches solo miraba piezas
-- de >= 10 min (`BACHE_MIN_SECONDS`); toda inactividad menor era invisible. El
-- nuevo modelo hace visible el EXCESO: cada pieza por debajo de 10 min aporta
-- `max(0, pieza − máximo tolerable)` a un bucket por período de trabajo (spec
-- R1/R3). Este máximo es POR TAREA y configurable desde el form.
--
-- POR QUÉ ADITIVA CON BACKFILL: la spec R1.2 exige que las tareas existentes
-- NO cambien su tolerancia efectiva como efecto colateral. Por eso el UPDATE
-- copia el `gap_threshold_seconds` que ya tenían (migración 029) y el
-- `DEFAULT 120` es SOLO un backstop de DDL para las altas nuevas (O1: el
-- form/action lo exigen, así que nunca debería quedar en el default).
--
-- `gap_threshold_seconds` queda DEPRECADO (R1.3): se deja de leer como base,
-- pero NO se dropea (dropear rompería el histórico y el payload derivado 072,
-- que lo guarda como parte de su sello).
--
-- Idempotencia: el runner saltea la migración ya aplicada (schema_migrations),
-- así que el ALTER no lleva IF NOT EXISTS (SQLite no lo soporta; mismo patrón
-- que 029/066).
ALTER TABLE tasks ADD COLUMN max_gap_tolerance_seconds INTEGER NOT NULL DEFAULT 120;

UPDATE tasks SET max_gap_tolerance_seconds = gap_threshold_seconds;
