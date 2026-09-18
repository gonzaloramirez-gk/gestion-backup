-- supabase-slice-01.sql — Postgres DDL for slice 01: `holidays` only.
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

CREATE TABLE IF NOT EXISTS holidays (
  date DATE PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'feriado',
  source TEXT NOT NULL DEFAULT 'api'
    CHECK (source IN ('api', 'override', 'fallback', 'manual'))
);
