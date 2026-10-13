-- 105: agregado horario de plataforma — segundos de bruto VÁLIDO por hora ART
-- del INICIO de la tarea, por (día, schema, usuario). Insumo del comparativo
-- "% de trabajo por hora" de /analytics (misma atribución por INICIO que los
-- gráficos por franja existentes; solo spans válidos, regla `toInterval`).
--
-- DDL-only + reset del marcador (078): el rebuild del boot repuebla ESTA tabla
-- junto con `initiative_delivery_daily` (mismo fold, misma carga de crudos).
CREATE TABLE IF NOT EXISTS initiative_delivery_hourly (
  art_date     TEXT    NOT NULL,
  schema_id    TEXT    NOT NULL,
  rpc_username TEXT    NOT NULL,
  hour         INTEGER NOT NULL,
  seconds      INTEGER NOT NULL,
  PRIMARY KEY (art_date, schema_id, rpc_username, hour)
) WITHOUT ROWID;

DELETE FROM initiative_delivery_daily_meta WHERE key = 'backfill-complete';
