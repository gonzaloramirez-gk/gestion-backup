-- 106: unión de tiempos por (día, iniciativa, usuario) — "optimizado desde el
-- principio": las vistas de /analytics leen ESTE agregado en lugar de escanear
-- filas crudas al render (principio del repo: las vistas no agregan al vuelo).
--
-- - `union_seconds` = segundos efectivos del par (tramos solapados cuentan una
--   vez; spans válidos, regla `toInterval` en plataforma / tramos de fila en
--   planilla).
-- - `intervals_json` = tramos FUSIONADOS del día en segundos ART
--   ([startSec,endSec]): un día nunca cruza medianoche, así que los
--   consumidores recomputan unión/solapado ENTRE iniciativas desde este
--   payload compacto, sin tocar crudos.
--
-- Mantención: `recomputeDeliveryDaily` (plataforma, mismo fold de crudos) y el
-- writer único de planilla (`recomputeTaskSheetDates`). Población inicial:
-- backfills de boot (plataforma dentro del rebuild de 077/078; planilla con
-- marcador propio `user-time-sheet-complete`).
CREATE TABLE IF NOT EXISTS initiative_user_time_days (
  art_date       TEXT    NOT NULL,
  source         TEXT    NOT NULL CHECK (source IN ('sheet','supabase')),
  scope_id       TEXT    NOT NULL,
  user_key       TEXT    NOT NULL,
  union_seconds  INTEGER NOT NULL,
  intervals_json TEXT    NOT NULL,
  computed_at    TEXT    NOT NULL,
  PRIMARY KEY (art_date, source, scope_id, user_key)
) WITHOUT ROWID;

DELETE FROM initiative_delivery_daily_meta WHERE key IN ('backfill-complete', 'user-time-sheet-complete');
