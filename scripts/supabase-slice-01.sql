-- supabase-slice-01.sql — Postgres DDL for slice 01: `holidays` only.
--
-- ===========================================================================
-- WHAT IS AUTHORITATIVE FOR WHAT (read before applying anything)
-- ===========================================================================
-- TABLE SHAPE (columns, types, indexes, constraints) is authored in
-- lib/db/drizzle-schema.ts and NOTHING ELSE. The generated migration history
-- in ./drizzle (produced by `npx drizzle-kit generate`) is the SQL rendering of
-- that file, and it matches the schema BY CONSTRUCTION. This file predates the
-- generated history and is retained for the things a schema declaration cannot
-- express; it is NOT a second source of table shape, and a column added to
-- drizzle-schema.ts is expected in the generated SQL, not here.
--
-- WHAT ONLY THIS FILE (AND ITS SIBLING SLICES) CAN CARRY, because Drizzle's
-- schema language does not model any of it:
--   * ROW LEVEL SECURITY — the RLS section of supabase-slice-04.sql. RLS is
--     DDL on the table, not a column, so it is invisible to
--     drizzle-kit generate and is preserved here deliberately. Dropping it
--     would silently leave every table readable to anon/authenticated roles.
--   * PostgREST schema exposure and GRANTs (see the commented step below).
--
-- ===========================================================================
-- NAMESPACE: `tracker`, NOT `public`
-- ===========================================================================
-- Every tracker table lives in the `tracker` Postgres schema. Two independent
-- reasons, both load-bearing:
--   1. The host platform already owns `public.initiatives`. Emitting tracker
--      tables into `public` would collide with objects this project does not
--      own.
--   2. ~63 raw SQL sites in lib/services, lib/actions, lib/domain and
--      lib/db/repos reference tables UNQUALIFIED (`FROM tasks`), and resolve
--      them through `search_path`, which lib/db/drizzle.ts pins to `tracker` in
--      the connection startup packet. Drizzle emits "tracker"."tasks"; the raw
--      SQL emits `tasks`. They only agree because of that `search_path`.
--      tests/sql-namespace-boundaries.test.ts is the tripwire.
-- Every object below is therefore written as `tracker.<name>`, and the schema
-- itself is created first, so the file is re-runnable from an empty database.
--
-- HOW TO APPLY: paste this file into the Supabase SQL Editor and run it.
-- REST cannot apply DDL, so this step is manual (one time per environment).
--
-- SOURCE: lib/db/migrations/041_holidays.sql (SQLite).
-- SCOPE: `holidays` table only. `holidays_cache_meta` and `holiday_removals`
-- come in later slices; libsql stays the live path (no cutover).

-- TRANSLATION DECISIONS (SQLite -> Postgres):
-- 1. `date TEXT PRIMARY KEY` (ISO YYYY-MM-DD) -> `DATE PRIMARY KEY`.
--    Postgres DATE sorts/compares natively, so the repo's
--    `WHERE date BETWEEN ? AND ? ORDER BY date ASC` works unchanged with
--    real date semantics instead of lexicographic TEXT comparison.
-- 2. No AUTOINCREMENT in this table (TEXT/DATE natural key) -> nothing to
--    translate. Future slices with `INTEGER PRIMARY KEY AUTOINCREMENT` must
--    use `GENERATED ALWAYS AS IDENTITY`.
-- 3. No COLLATE NOCASE in this table -> nothing to translate. Future slices
--    with `ORDER BY x COLLATE NOCASE` should use `CITEXT` or `LOWER(x)`.
-- 4. `source` had NO check in SQLite (domain lives in TS: lib/db/schema.ts
--    HolidayRow) -> added an explicit CHECK here so Postgres enforces the
--    same 'api' | 'override' | 'fallback' | 'manual' domain at the DB level.
-- 5. TEXT DEFAULTs ('feriado', 'api') map 1:1 -> kept as-is.
-- 6. The repo upsert `ON CONFLICT (date) DO UPDATE` is valid Postgres
--    unchanged -> no rewrite needed on the write path.
-- 7. IF NOT EXISTS makes this script safe to re-run from the SQL Editor.

-- The tracker namespace. Created here (and by the generated migrations in
-- ./drizzle) so this file runs standalone on an empty database. `public` is
-- never used: see the NAMESPACE block at the top of this file.
CREATE SCHEMA IF NOT EXISTS "Gestion_supervisores";

CREATE TABLE IF NOT EXISTS "Gestion_supervisores".holidays (
  date DATE PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'feriado',
  source TEXT NOT NULL DEFAULT 'api'
    CHECK (source IN ('api', 'override', 'fallback', 'manual'))
);
