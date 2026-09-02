-- Iniciativas: mapa de columnas de hoja por tarea + archivado (048).
-- sheet_column_map: JSON { user, date, status?, results[], timestampStart?, timestampEnd?, detail?, offeringAtt?, rivalAtt? }
--   (columna REAL de la hoja por rol; NULL = legacy: aliases hardcodeados).
-- archived_at: iniciativas archivadas no se sincronizan pero conservan el historial.
ALTER TABLE tasks ADD COLUMN archived_at TEXT;
ALTER TABLE tasks ADD COLUMN sheet_column_map TEXT;