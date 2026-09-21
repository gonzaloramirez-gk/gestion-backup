-- 078_initiative_delivery_daily_meta.sql — completion marker for the
-- `initiative_delivery_daily` boot backfill (migration 077 / DDL only).
--
-- The backfill folds the raw `initiative_deliveries` rows at boot. A guard on
-- "the aggregate already has rows" is NOT a completion signal: if the process
-- dies between insert chunks during the FIRST post-deploy boot, the table is
-- left PARTIAL and that guard then skips it forever — silent under-counting in
-- production. This key/value table records COMPLETION instead (same shape as
-- `peopleforce_sync_meta`): the backfill writes `backfill-complete` only after
-- the final insert chunk, so a partial table has no marker and is rebuilt.
CREATE TABLE IF NOT EXISTS initiative_delivery_daily_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
