-- 077_initiative_delivery_daily.sql — daily deliveries aggregate (DDL ONLY).
--
-- /analytics' platform panel (getInitiativeAnalytics) reads whole ranges of
-- `initiative_deliveries`: 145,568 rows over 17 art_date days on the prod copy.
-- This table materializes the per-(art_date, schema_id, rpc_username) day
-- totals so that read becomes a small scan over ~953 rows.
--
-- DDL ONLY — population is an IDEMPOTENT JS BOOT BACKFILL
-- (lib/db/backfill-delivery-daily.ts), NOT a SQL INSERT here. Two reasons:
--   1. The migration runner only executes `.sql` files (lib/db/migrate.ts runs
--      `executeMultiple`), so it cannot call the shared JS fold.
--   2. SQLite `lower()` is ASCII-only: it leaves `ÑANDÚ` unchanged, while the
--      live read path keys with JS `trim().toLowerCase()` (`ñandú`). A SQL
--      backfill would split non-ASCII usernames into two keys and break
--      key-normalization parity. The key column is populated with the SAME
--      `normalizeDeliveryUsername` helper the read path uses.
--
-- rpc_username stores the NORMALIZED key (JS `trim().toLowerCase()`).
-- WITHOUT ROWID: the table is only ever read by PK seek, so the implicit rowid
-- b-tree would be dead weight on every write.

CREATE TABLE IF NOT EXISTS initiative_delivery_daily (
  art_date          TEXT    NOT NULL,
  schema_id         TEXT    NOT NULL,
  rpc_username      TEXT    NOT NULL,
  done_count        INTEGER NOT NULL,
  retry_count       INTEGER NOT NULL,
  sum_duration      REAL    NOT NULL,
  rpc_full_name     TEXT,
  last_submitted_at TEXT,
  PRIMARY KEY (art_date, schema_id, rpc_username)
) WITHOUT ROWID;

-- `?schema=` variant: (schema_id, art_date) range scan that carries the payload
-- columns so the scan is index-only (the raw `?schema=` read is not covering).
CREATE INDEX IF NOT EXISTS idx_initiative_delivery_daily_schema_date
  ON initiative_delivery_daily (
    schema_id, art_date, rpc_username, done_count, retry_count,
    sum_duration, rpc_full_name, last_submitted_at
  );
