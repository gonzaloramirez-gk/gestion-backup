-- 071_sheet_rows_read_indexes.sql — índices de lectura para bajar Rows Read en Turso.
--
-- PARA QUÉ (auditoría de reads 2026-09-16; referencia M6 = 106.000 filas en 37
-- fechas). Sin cambios de comportamiento: solo agrega índices que el planner
-- puede usar para NO caminar toda la tabla/tarea.
--
-- 1) Lecturas filtradas por fecha de UNA tarea (`task_id = ? AND date IN (…)`):
--    recompute incremental del sync, diálogos de bache y overview. Sin un
--    índice con `date` accesible el planner camina TODO el índice de la tarea
--    (en M6: ~106.000 filas por corrida). Con (task_id, date) puede hacer
--    SEARCH por task_id + date y leer solo esas fechas.
--    NOTA: la migración 030 ya creó `idx_sheet_rows_task_date` con
--    (task_id, date). Este IF NOT EXISTS es idempotente: donde ya existe, esta
--    sentencia NO la toca (el seek es el mismo — la query hace SELECT * y
--    ordena por member_id, así que las columnas extra no cambian el plan); en
--    bases que no la tengan (o la hayan perdido), la crea ya con las 4
--    columnas para cubrir también el orden por miembro.
--
-- 2) Cobertura cross-task por fecha (`date = ? AND member_id IN (…)`):
--    sin índice propio el planner resuelve por idx_sheet_rows_unique con
--    skip-scan `ANY(task_id)` (en M6: ~143.000 filas por día). Con
--    (date, member_id) pasa a SEARCH por ambos campos y lee solo esos miembros.
--
-- Los índices UNIQUE existentes (idx_sheet_rows_dedup / idx_sheet_rows_unique)
-- NO se borran ni se modifican: sostienen la idempotencia del insert.
CREATE INDEX IF NOT EXISTS idx_sheet_rows_task_date
  ON task_sheet_rows (task_id, date, member_id, sort_order);

CREATE INDEX IF NOT EXISTS idx_sheet_rows_date_member
  ON task_sheet_rows (date, member_id);
