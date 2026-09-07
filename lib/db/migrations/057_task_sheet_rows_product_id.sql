-- 057: GLOBAL_USER_PRODUCT_ID en task_sheet_rows + dedupe de duplicados del origen.
--
-- La planilla M6 exporta CADA fila física DOS veces (mismo producto, misma
-- ventana; difieren solo en posición). Al no existir el id del producto en
-- la BD, el sync importaba ambas copias y los baches intra-tarea se
-- duplicaban (una señal por copia). Guardamos el product_id del CSV para
-- dedupe a nivel app: mismo (task, member, date, product_id) → se ignora la
-- segunda copia. NULL para filas previas a esta migración o planillas sin la
-- columna (el dedupe por contenido de insertSheetRows sigue como estaba).
ALTER TABLE task_sheet_rows ADD COLUMN product_id TEXT;