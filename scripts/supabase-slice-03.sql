-- supabase-slice-03.sql — Postgres parity DDL applied to the TEST instance.
--
-- ===========================================================================
-- WHAT IS AUTHORITATIVE FOR WHAT (read before applying anything)
-- ===========================================================================
-- TABLE SHAPE (columns, types, indexes, constraints) is authored in
-- lib/db/drizzle-schema.ts and NOTHING ELSE. The generated migration history in
-- ./drizzle (produced by `npx drizzle-kit generate`) is the SQL rendering of
-- that file and matches the schema BY CONSTRUCTION. This file predates the
-- generated history and exists for the adjustments a fresh CREATE TABLE cannot
-- express on an already-populated database — relaxing a NOT NULL that SQLite
-- allowed (section 2), adding an identity column (section 3). It is NOT a
-- source of table shape; do not add new columns here.
--
-- WHAT ONLY THE SLICE SQL FILES CAN CARRY, because Drizzle's schema language
-- does not model any of it: ROW LEVEL SECURITY (see supabase-slice-04.sql) and
-- PostgREST schema exposure (commented step there).
--
-- ===========================================================================
-- NAMESPACE: `tracker`, NOT `public`
-- ===========================================================================
-- Every table touched below is `tracker.<name>`. The host platform already
-- owns `public.initiatives`, and ~63 raw SQL sites in lib/ reference tables
-- unqualified through a `search_path` that lib/db/drizzle.ts pins to `tracker`
-- in the connection startup packet. Full reasoning in the NAMESPACE block of
-- scripts/supabase-slice-01.sql. The `CREATE SCHEMA` below makes this file
-- runnable on its own; it is a no-op when the generated migrations ran first.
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
--
-- (The old C4 block added `seq` to `initiative_deliveries`; that table was
-- retired in favor of reading the platform RPC directly, so there is nothing
-- to alter here anymore.)

CREATE SCHEMA IF NOT EXISTS "Gestion_supervisores";

CREATE INDEX IF NOT EXISTS idx_users_role ON "Gestion_supervisores".users (role);

ALTER TABLE "Gestion_supervisores".task_daily_stats ALTER COLUMN rows_with_elapsed DROP NOT NULL;
ALTER TABLE "Gestion_supervisores".task_daily_stats ALTER COLUMN rows_with_elapsed SET DEFAULT 0;
ALTER TABLE "Gestion_supervisores".task_daily_stats ALTER COLUMN total_gap_seconds DROP NOT NULL;
ALTER TABLE "Gestion_supervisores".task_daily_stats ALTER COLUMN total_gap_seconds SET DEFAULT 0;
ALTER TABLE "Gestion_supervisores".task_daily_stats ALTER COLUMN max_gap_seconds DROP NOT NULL;
ALTER TABLE "Gestion_supervisores".task_daily_stats ALTER COLUMN max_gap_seconds SET DEFAULT 0;
ALTER TABLE "Gestion_supervisores".task_daily_stats ALTER COLUMN gap_count DROP NOT NULL;
ALTER TABLE "Gestion_supervisores".task_daily_stats ALTER COLUMN gap_count SET DEFAULT 0;

ALTER TABLE "Gestion_supervisores".task_goals ALTER COLUMN member_ids DROP NOT NULL;
ALTER TABLE "Gestion_supervisores".task_goals ALTER COLUMN member_ids SET DEFAULT '[]';
