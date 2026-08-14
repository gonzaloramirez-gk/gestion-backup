-- 030_immutable_sheet_rows.sql — modelo inmutable de filas de planilla.
--
-- Antes: cada sync hacía DELETE (fechas del día) + re-INSERT de todo lo que
-- la hoja mostraba en ese instante → si el cliente borraba filas, perdíamos
-- el registro (y los baches asociados). Además ~9k rows escritas × 96 syncs
-- por día agotaban el free tier de Turso.
--
-- Ahora: las filas se INSERTAN SOLO si son nuevas (nunca se borran) y los
-- stats se recalculan desde nuestra BD acumulada. La BD es un registro
-- inmutable de TODO lo que vimos: el 100% del día queda aunque la hoja
-- borre filas.

-- Dedupe: la misma fila (mismo sort_order en la hoja) no se re-inserta.
-- Pre-verificado en prod: 0 duplicados actuales.
CREATE UNIQUE INDEX IF NOT EXISTS idx_sheet_rows_dedup
  ON task_sheet_rows (task_id, member_id, date, sort_order);

-- Recálculo diario de stats: lectura por (task_id, date) — evita el scan
-- de toda la tabla en cada sync.
CREATE INDEX IF NOT EXISTS idx_sheet_rows_task_date
  ON task_sheet_rows (task_id, date);
