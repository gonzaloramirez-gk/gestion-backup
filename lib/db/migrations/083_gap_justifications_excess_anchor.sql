-- 083_gap_justifications_excess_anchor.sql — anclaje propio del exceso justificado.
--
-- POR QUÉ (rework-baches, 2026-09-23): justificar exceso reusa el flujo del
-- slider (motivo/link, inmutabilidad y void de la 065) pero NO puede anclarse
-- en una ventana sintética: inventar un from/to colisionaría con las claves de
-- bache reales (decisión D2). Por eso la fila guarda su PROPIO anclaje (fecha +
-- período) y `anchor_kind` distingue el tipo de justificación.
--
-- `anchor_kind` = 'window' en TODAS las filas existentes (default de la
-- columna) y en las de bache; 'excess' en las nuevas. `excess_date` /
-- `excess_period` quedan NULL en las filas de bache (que siguen anclando por
-- `gap_date` + ventana). El índice (task_id, excess_date, excess_period) sirve
-- la lectura del exceso justificado por período.
--
-- Aditiva: mismas columnas que 066 (ALTER sin IF NOT EXISTS; el runner saltea
-- la migración ya aplicada).
ALTER TABLE gap_justifications ADD COLUMN anchor_kind TEXT NOT NULL DEFAULT 'window';
ALTER TABLE gap_justifications ADD COLUMN excess_date TEXT NULL;
ALTER TABLE gap_justifications ADD COLUMN excess_period TEXT NULL;

CREATE INDEX IF NOT EXISTS idx_gap_justifications_excess_lookup
  ON gap_justifications (task_id, excess_date, excess_period);
