-- 041_task_sheet_rows_unique.sql — UNIQUE por posición (sort_order).
--
-- Antecedente: 030 creó idx_sheet_rows_dedup (task_id, member_id, date,
-- sort_order) SIN result. Este índice cubre el caso base (misma posición,
-- cualquier result). Se eliminan duplicados por su propia clave antes de
-- crear el índice (por si alguna DB acumuló repeticiones de posición).
--
-- NOTA: los duplicados REALES (misma fila física re-leída con distinto
-- sort_order, ej. cambio de esquema 030) se resuelven en 042 por CONTENIDO.

-- 1) Eliminar duplicados por posición conservando la fila más antigua.
DELETE FROM task_sheet_rows
WHERE id NOT IN (
  SELECT MIN(id) FROM task_sheet_rows
  GROUP BY task_id, member_id, date, result, sort_order
);

-- 2) UNIQUE por posición + result: el INSERT OR IGNORE ignora re-lecturas
-- en la misma posición.
CREATE UNIQUE INDEX idx_sheet_rows_unique
  ON task_sheet_rows (task_id, member_id, date, result, sort_order);

-- 3) El índice de lookup viejo queda cubierto por el prefijo del UNIQUE.
DROP INDEX idx_sheet_rows_lookup;