-- supabase-slice-03.sql — Postgres parity DDL applied to the TEST instance.
--
-- HOW TO APPLY: paste this file into the Supabase SQL Editor and run it, or
-- run it through any Postgres client. Idempotent: safe to re-run.
--
-- WHY THIS FILE EXISTS: `drizzle-kit push` hangs during schema introspection
-- on this pooler (pgbouncer transaction mode), so the schema-list changes were
-- applied as explicit DDL. Keep it in sync with lib/db/drizzle-schema.ts.
--
-- SCOPE:
-- 1. S1: idx_users_role was missing (SQLite migration 013_pm_roles.sql).
-- 2. S2: five columns were NOT NULL in PG but nullable in SQLite
--       (ALTER TABLE ... ADD COLUMN ... DEFAULT does not imply NOT NULL).
-- 3. C4: initiative_deliveries.seq — monotonic identity marker replacing
--       MAX(rowid) for getDataVersionDrizzle (O(1) with its index; COUNT(*)
--       is O(n) and blind to a same-cardinality delete+insert). NOT xmin,
--       which moves on updates.

CREATE INDEX IF NOT EXISTS idx_users_role ON users (role);

ALTER TABLE task_daily_stats ALTER COLUMN rows_with_elapsed DROP NOT NULL;
ALTER TABLE task_daily_stats ALTER COLUMN rows_with_elapsed SET DEFAULT 0;
ALTER TABLE task_daily_stats ALTER COLUMN total_gap_seconds DROP NOT NULL;
ALTER TABLE task_daily_stats ALTER COLUMN total_gap_seconds SET DEFAULT 0;
ALTER TABLE task_daily_stats ALTER COLUMN max_gap_seconds DROP NOT NULL;
ALTER TABLE task_daily_stats ALTER COLUMN max_gap_seconds SET DEFAULT 0;
ALTER TABLE task_daily_stats ALTER COLUMN gap_count DROP NOT NULL;
ALTER TABLE task_daily_stats ALTER COLUMN gap_count SET DEFAULT 0;

ALTER TABLE task_goals ALTER COLUMN member_ids DROP NOT NULL;
ALTER TABLE task_goals ALTER COLUMN member_ids SET DEFAULT '[]';

ALTER TABLE initiative_deliveries
  ADD COLUMN IF NOT EXISTS seq bigint GENERATED ALWAYS AS IDENTITY;

CREATE INDEX IF NOT EXISTS idx_initiative_deliveries_seq
  ON initiative_deliveries (seq);
