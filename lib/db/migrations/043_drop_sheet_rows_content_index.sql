-- 043_drop_sheet_rows_content_index.sql — retira el UNIQUE por contenido de
-- 042 (versión previa) que rompía Price Validation (N resultados de la misma
-- fila con timestamps y resultado idénticos colapsaban a 1). El dedup
-- continuo vive en insertSheetRows (pre-chequeo de contenido a nivel app).
DROP INDEX IF EXISTS idx_sheet_rows_content;