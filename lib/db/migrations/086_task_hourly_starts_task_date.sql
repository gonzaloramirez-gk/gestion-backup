-- 086_task_hourly_starts_task_date.sql — seek exacto para el DELETE por tarea+fecha.
--
-- El tick del worker corre por tarea y por fecha:
--   DELETE FROM task_hourly_starts WHERE task_id = ? AND date IN (?)
-- Con solo la PK (task_id, member_id, date, hour) el motor hace seek por
-- task_id y despues escanea todos los (member_id, date, hour) de esa tarea
-- para matchear date: ~6.700 filas leidas para borrar ~101 (Top Queries 24h:
-- 6.710 avg x 1.810/dia = ~12,1M rows/dia). El indice compuesto (task_id,
-- date) salta directo a las filas objetivo: ~101 leidas por ejecucion.
--
-- Solo cambia COMO el motor encuentra las filas, nunca CUALES: el DELETE
-- borra exactamente las mismas filas, los recomputes posteriores ven la
-- misma tabla. Sin cambio de comportamiento posible.
--
-- Idempotent: IF NOT EXISTS es no-op si el indice ya existe.

CREATE INDEX IF NOT EXISTS idx_task_hourly_starts_task_date
  ON task_hourly_starts (task_id, date);
