-- 072_task_sheet_derived.sql — payload derivado de planilla por tarea (Etapa 2).
--
-- PARA QUÉ (auditoría de reads 2026-09-16): `SELECT * FROM task_sheet_rows
-- WHERE task_id = ?` (listAllSheetRows) = 106.000 filas × 525 ejecuciones/día
-- = 55,65M de 55,9M de Rows Read de Turso. La vista de detalle de planilla
-- reconstruía en CADA render (por instancia efímera) las stats, los gaps y la
-- intensidad escaneando TODO el histórico de la tarea.
--
-- Qué guarda: el MISMO derivado que hoy vive en el cache in-process de 30s
-- (`SheetDerivedCacheEntry`): stats por (miembro, fecha, resultado),
-- `gapDetails` (top 5 gaps por miembro-fecha) e `intensity` por
-- (miembro, fecha), serializados como JSON plano. Lo escribe el WRITER
-- (`recomputeTaskSheetDates`, que ya lee solo las fechas afectadas) mergeando
-- esas fechas; el render lo lee con UN SELECT por PK (1 fila) en vez de
-- escanear las filas.
--
-- Frescura: `computed_at` es el sello del sync que lo escribió (mismo ISO que
-- `tasks.last_synced_at`); el render recalcula si el sello es posterior (o si
-- falta el payload, o si cambió `gap_threshold_seconds`). `gap_threshold_seconds`
-- se guarda aparte porque `gapDetails` depende del umbral de la tarea.
--
-- Aditiva: no toca `task_sheet_rows` ni `task_daily_stats` (siguen siendo la
-- fuente de verdad; esto es un derivado recalculable).
CREATE TABLE IF NOT EXISTS task_sheet_derived (
  task_id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  gap_threshold_seconds INTEGER NOT NULL,
  computed_at TEXT NOT NULL
);
