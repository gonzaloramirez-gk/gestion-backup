-- 026_task_day_first_rows.sql — Persistencia de la primera tarea del día.
--
-- Cuando el cliente borra de la planilla filas con not_found para
-- reprocesarlas, la primera tarea del día (la que fija el inicio real de
-- jornada / coverage_start) puede desaparecer del próximo sync. Esta tabla
-- guarda la primera fila con timestamp de cada (task, member, date): el
-- sync SOLO la upserta (nunca la borra), así el dato de inicio sobrevive
-- aunque la fila ya no esté en la planilla.

CREATE TABLE IF NOT EXISTS task_day_first_rows (
  task_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  date TEXT NOT NULL,
  timestamp_start TEXT NOT NULL,
  timestamp_end TEXT NOT NULL,
  elapsed_seconds INTEGER,
  result TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (task_id, member_id, date)
);

CREATE INDEX IF NOT EXISTS idx_task_day_first_rows_task_date
  ON task_day_first_rows (task_id, date);
