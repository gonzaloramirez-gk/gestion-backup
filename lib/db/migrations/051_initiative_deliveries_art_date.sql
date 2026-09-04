-- Índice por art_date en entregas (051) — NUEVA, no toca la 050 (ya aplicada).
--
-- Los WHERE del repo filtran `art_date = ?` solo (listDeliveriesByDate) o
-- `art_date = ? AND schema_id = ?` (listDeliveriesByDateAndSchema): el
-- compuesto (art_date, schema_id) sirve a AMBOS (prefijo art_date para el
-- primero, match total para el segundo). El índice existente
-- (schema_id, art_date) de la 050 cubre el orden inverso (por iniciativa).
CREATE INDEX IF NOT EXISTS idx_initiative_deliveries_art_date
  ON initiative_deliveries(art_date, schema_id);
