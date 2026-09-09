-- 060: supervisor "de guardia" en guaridas de finde — flag por asignación
-- (fecha, persona). La exportación (CSV/PNG) excluye supervisores salvo el
-- marcado de guardia; los trabajadores siempre se incluyen.
--
-- ALTER TABLE simple (SQLite): las filas existentes quedan en 0 (no de
-- guardia). El save de /guaridas hace delete + insert por fecha, así que el
-- flag viaja en el payload del save (ver saveGuaridasAction) y el toggle
-- inmediato usa UPDATE directo (setWeekendOnDuty).
ALTER TABLE weekend_assignments ADD COLUMN is_on_duty INTEGER NOT NULL DEFAULT 0;
