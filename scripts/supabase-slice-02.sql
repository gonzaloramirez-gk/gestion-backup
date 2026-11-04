-- supabase-slice-02.sql — Postgres DDL for slice 02: `holidays_cache_meta` + `holiday_removals`.
--
-- ===========================================================================
-- WHAT IS AUTHORITATIVE FOR WHAT (read before applying anything)
-- ===========================================================================
-- TABLE SHAPE (columns, types, indexes, constraints) is authored in
-- lib/db/drizzle-schema.ts and NOTHING ELSE. The generated migration history in
-- ./drizzle (produced by `npx drizzle-kit generate`) is the SQL rendering of
-- that file and matches the schema BY CONSTRUCTION. This file predates the
-- generated history and is retained for what a schema declaration cannot
-- express — RLS, PostgREST exposure, GRANTs. It is NOT a second source of table
-- shape: a column added to drizzle-schema.ts is expected in the generated SQL,
-- not here.
--
-- WHAT ONLY THE SLICE SQL FILES CAN CARRY, because Drizzle's schema language
-- does not model any of it:
--   * ROW LEVEL SECURITY — see the RLS section of supabase-slice-04.sql. RLS is
--     DDL on the table, not a column, so it is invisible to drizzle-kit
--     generate and is preserved here deliberately.
--   * PostgREST schema exposure and GRANTs (commented step below).
--
-- ===========================================================================
-- NAMESPACE: `tracker`, NOT `public`
-- ===========================================================================
-- Every tracker table lives in the `tracker` Postgres schema: the host
-- platform already owns `public.initiatives`, and ~63 raw SQL sites in lib/
-- reference tables unqualified through a `search_path` that lib/db/drizzle.ts
-- pins to `tracker` in the connection startup packet. See the NAMESPACE block
-- in scripts/supabase-slice-01.sql for the full reasoning; this file follows
-- the same convention.
-- HOW TO APPLY: paste this file into the Supabase SQL Editor and run it.
-- REST cannot apply DDL, so this step is manual (one time per environment).
--
-- SOURCE: lib/db/migrations/041_holidays.sql (`holidays_cache_meta`) and
-- lib/db/migrations/046_holiday_removals.sql (`holiday_removals`).
-- SCOPE: these two tables only. `holidays` shipped in slice 01
-- (scripts/supabase-slice-01.sql); libsql stays the live path (no cutover).
--
-- TRANSLATION DECISIONS (SQLite -> Postgres):
-- 1. `holidays_cache_meta`: `key TEXT PRIMARY KEY, value TEXT NOT NULL`
--    maps 1:1 -> kept as-is. Opaque string KV (e.g. `last_fetch` ART ISO
--    date); no date semantics needed, so TEXT stays TEXT.
-- 2. `holiday_removals.date TEXT PRIMARY KEY` (ISO YYYY-MM-DD) ->
--    `DATE PRIMARY KEY`, same call as slice 01 `holidays.date`: Postgres
--    DATE sorts/compares natively and serializes back as YYYY-MM-DD, so the
--    repo's `SELECT date FROM holiday_removals` keeps its shape.
-- 3. `holiday_removals.removed_at TEXT NOT NULL` (ART ISO date from
--    `todayISO()`, always YYYY-MM-DD) -> `DATE NOT NULL` for the same
--    reason: the domain only ever stores ISO dates here, and DATE validates
--    that at the DB level. PostgREST accepts 'YYYY-MM-DD' strings on write
--    and returns YYYY-MM-DD on read, so the TS type stays `string`.
-- 4. The repo write `INSERT OR IGNORE INTO holiday_removals` maps to
--    PostgREST `Prefer: resolution=ignore-duplicates` (no client rewrite of
--    the ignore semantic needed); the KV upsert
--    `ON CONFLICT (key) DO UPDATE` maps to `resolution=merge-duplicates`,
--    same as slice 01.
-- 5. IF NOT EXISTS makes this script safe to re-run from the SQL Editor.

CREATE SCHEMA IF NOT EXISTS "Gestion_supervisores";

CREATE TABLE IF NOT EXISTS "Gestion_supervisores".holidays_cache_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS "Gestion_supervisores".holiday_removals (
  date DATE PRIMARY KEY,
  removed_at DATE NOT NULL
);
