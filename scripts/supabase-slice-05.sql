-- supabase-slice-05.sql — Postgres parity DATA for SQLite migrations 097, 101,
-- 102, plus the explicit decision for the backfill markers reset by 103-106.
--
-- ===========================================================================
-- WHAT IS AUTHORITATIVE FOR WHAT (read before applying anything)
-- ===========================================================================
-- TABLE SHAPE (columns, types, indexes, constraints) is authored in
-- lib/db/drizzle-schema.ts and NOTHING ELSE. The generated migration history in
-- ./drizzle (produced by `npx drizzle-kit generate`) is the SQL rendering of
-- that file and matches the schema BY CONSTRUCTION. This file adds no column,
-- no index and no constraint, and it must never become a second source of
-- table shape.
--
-- WHAT ONLY A SQL FILE CAN CARRY HERE: ROWS. `drizzle-kit generate` renders
-- DDL only — it never emits an INSERT or an UPDATE — so a Supabase instance
-- built from ./drizzle alone is born with the 095-106 tables EMPTY. Migrations
-- 097/101/102 carry data as well as shape, and their data has no other carrier
-- on the Postgres side. That seed is this file's whole job.
--
-- ===========================================================================
-- NAMESPACE: `tracker`, NOT `public`
-- ===========================================================================
-- Every table touched below is `tracker.<name>` and every statement QUALIFIES
-- it, so this file is correct no matter what `search_path` the session has.
-- See the NAMESPACE block of scripts/supabase-slice-01.sql for the full
-- reasoning (`public.initiatives` belongs to the host platform; ~63 raw SQL
-- sites in lib/ resolve unqualified names through a `search_path` that
-- lib/db/drizzle.ts pins to `tracker`).
-- HOW TO APPLY: paste this file into the Supabase SQL Editor and run it, or
-- run it through any Postgres client. One time per environment. IDEMPOTENT:
-- mostly a no-op on a second run (see TRANSLATION DECISIONS 3-8).
--
-- SOURCE: lib/db/migrations/097_employee_warning_activation_floor.sql (1 row),
-- lib/db/migrations/101_captcha_bot_templates_seed.sql (6 rows),
-- lib/db/migrations/102_captcha_bot_ranking_split.sql (3 UPDATEs + 3 INSERTs).
-- SCOPE: those three migrations only. The DDL of 095-106 is carried by
-- lib/db/drizzle-schema.ts + ./drizzle (task T4) and is NOT repeated here.
-- 096 (`employee_warning_meta` DDL + its own `activated_at` insert) arrived via
-- the same port; section 1 below supplies the resulting value, which is what a
-- fresh Supabase instance actually needs (see section 1).
--
-- TRANSLATION DECISIONS (SQLite -> Postgres):
-- 1. `INSERT OR IGNORE INTO` -> `INSERT ... ON CONFLICT (<pk>) DO NOTHING`.
--    Both seeds use fixed TEXT ids (`captcha_bot_templates.id`), so the
--    conflict target is the row's real PRIMARY KEY, taken from
--    lib/db/drizzle-schema.ts, never guessed.
-- 2. `julianday(value) < julianday(floor)` (097) -> `value::timestamptz <
--    floor::timestamptz`. The column holds ISO-8601 UTC strings from
--    `strftime('%Y-%m-%dT%H:%M:%fZ','now')` (096) and from migration 097, and
--    the read path parses it with `Date.parse` (lib/db/repos/
--    employee-late-warnings-drizzle.ts:130-135), so timestamptz is the
--    faithful comparison. Deliberate delta: `julianday()` yields NULL on a
--    malformed value (silently no update), while an invalid cast RAISES. A
--    loud failure during a hand-applied, one-time slice is preferable to
--    silently leaving the late-warning feature inactive.
-- 3. 097 is an UPDATE that only ever RAISES the floor. Postgres needs the row
--    to exist first (the DDL port creates the table empty and nothing else
--    seeds it on this side), so section 1 is INSERT ... ON CONFLICT DO UPDATE
--    with the same "never lower a later activation" guard in the WHERE clause:
--    a second run re-evaluates the guard and matches 0 rows.
-- 4. The `kind` rewrite of 102 (`'ranking' -> 'ranking_temporal'`) is
--    idempotent by construction on re-run: after the first run no row has
--    kind = 'ranking', so the second run matches 0 rows.
-- 5. The three `body` rewrites of 102 are GUARDED on the pre-split value from
--    101 (`WHERE id = <seed id> AND body = <101 body>`). A row the user has
--    already edited stops matching the guard, so a re-run is a no-op on it.
--    Without the guard the re-run would overwrite the edit with the seed
--    default — which is what this file used to do.
-- 6. DELETION IS NOT PRESERVED, and this file no longer pretends otherwise.
--    The two `INSERT ... ON CONFLICT DO NOTHING` blocks (sections 2 and 3c)
--    re-create a seed id whose row was deleted: a missing row produces no
--    conflict, so DO NOTHING does not stop the insert. Only EDITS are safe.
--    Keeping a delete durable needs a marker table, which is out of scope for
--    a one-time data slice; the honest contract is "user edits survive, deleted
--    defaults come back".
-- 7. RECOMMENDED ORDER: DDL -> data migration -> this file, and the order
--    matters. `scripts/migrate-data-to-supabase.ts` must land FIRST. On a fresh
--    instance, if this seed runs before the copy, the copy's own `ON CONFLICT
--    DO NOTHING` finds the seed defaults already planted at those fixed ids
--    and silently keeps THEM instead of the user's customized templates. With
--    the copy first, the seed INSERTs no-op against the real rows and the
--    guarded UPDATEs no-op against the already-split state — the state the Bot
--    tab owns. Applying the slice twice is safe; applying it before the copy
--    is not.
-- 8. No statement here DELETEs, TRUNCATEs or otherwise removes a row, and every
--    UPDATE carries a guard: this file can be re-applied to a live environment
--    without overwriting user edits. That is also why the marker decision in
--    section 4 is comment-only.

-- ---------------------------------------------------------------------------
-- 1. employee_warning_meta: durable activation floor (migration 097)
-- ---------------------------------------------------------------------------
-- 096 creates the KV table and inserts `activated_at = now()` at migration
-- time; 097 raises that value to the rollout floor so a deployment that ran
-- 096 earlier cannot keep a pre-feature activation. On Postgres the table is
-- created empty (DDL port) and is read by
-- lib/db/repos/employee-late-warnings-drizzle.ts:127-135, which returns null
-- when the key is missing — i.e. the ENTIRE late-warning feature is off. So
-- the row is required, not optional.
--
-- ON CONFLICT target: (key), the PRIMARY KEY declared at
-- lib/db/drizzle-schema.ts:1700-1703.
INSERT INTO "Gestion_supervisores".employee_warning_meta AS m (key, value)
VALUES ('activated_at', '2026-10-08T03:00:00.000Z')
ON CONFLICT (key) DO UPDATE
  SET value = EXCLUDED.value
  WHERE m.value::timestamptz < EXCLUDED.value::timestamptz;

-- ---------------------------------------------------------------------------
-- 2. captcha_bot_templates: default template bank (migration 101)
-- ---------------------------------------------------------------------------
-- 6 rows = 3 variations of kind 'ranking' + 3 of kind 'pending'. Variable
-- placeholders: ranking {fecha} {hora} {ranking} {total} {participantes};
-- pending {fecha} {hora} {pendientes} {umbral}. 102 (section 3) then splits the
-- three 'ranking' rows into 'ranking_temporal'.
--
-- Ids and bodies are copied VERBATIM from lib/db/migrations/
-- 101_captcha_bot_templates_seed.sql. `created_at` / `updated_at` are ISO-8601
-- UTC and land in `timestamptz` columns (lib/db/drizzle-schema.ts:1844-1845),
-- which Postgres parses natively.
--
-- DO NOTHING (not DO UPDATE) on purpose: this is a seed, not a sync. Once the
-- bank lives in the DB, editing a default variant is preserved on a re-run
-- (the existing id wins and the row is skipped). A DELETED seed row, however,
-- IS re-created — with no row there is no conflict to skip and no marker
-- remembers the delete (TRANSLATION DECISION 6). Same fixed-id semantics as
-- migration 101 on SQLite.
--
-- ON CONFLICT target: (id), the PRIMARY KEY declared at
-- lib/db/drizzle-schema.ts:1841.
-- Seed ONLY into an EMPTY table. A data-copied instance already carries these
-- rows (plus the ones the live UI created with random ids), and re-seeding
-- would add duplicates with different ids - the bot then selects a template the
-- old instance never had. Fresh DDL-only instances still get the seed.
DO $seed_tpl$
BEGIN
IF NOT EXISTS (SELECT 1 FROM "Gestion_supervisores".captcha_bot_templates) THEN
INSERT INTO "Gestion_supervisores".captcha_bot_templates
    (id, kind, body, created_by, created_at, updated_at)
VALUES
  ('captcha-bot-tpl-ranking-1', 'ranking', '🏁 *Ranking captcha* — {fecha} {hora}

{ranking}

Total del día: *{total}* completed entre {participantes} personas.', NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
  ('captcha-bot-tpl-ranking-2', 'ranking', '📊 Corte captcha de las {hora}

{ranking}

_{total} completadas · {participantes} participantes_', NULL, '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:01.000Z'),
  ('captcha-bot-tpl-ranking-3', 'ranking', 'Top del día — captcha {fecha}

{ranking}

¡Buen ritmo! 🚀', NULL, '2026-01-01T00:00:02.000Z', '2026-01-01T00:00:02.000Z'),
  ('captcha-bot-tpl-pending-1', 'pending', '⚠️ *Captcha*: hay *{pendientes}* tareas pendientes (umbral {umbral}). Hora: {hora}.', NULL, '2026-01-01T00:00:03.000Z', '2026-01-01T00:00:03.000Z'),
  ('captcha-bot-tpl-pending-2', 'pending', '🚨 Se acumularon *{pendientes}* captchas sin tomar a las {hora} (más de {umbral}).', NULL, '2026-01-01T00:00:04.000Z', '2026-01-01T00:00:04.000Z'),
  ('captcha-bot-tpl-pending-3', 'pending', 'Ojo: la cola de captcha está en *{pendientes}* pendientes ({fecha} {hora}).', NULL, '2026-01-01T00:00:05.000Z', '2026-01-01T00:00:05.000Z')
ON CONFLICT (id) DO NOTHING;
END IF;
END $seed_tpl$;

-- ---------------------------------------------------------------------------
-- 3. captcha_bot_templates: ranking split (migration 102)
-- ---------------------------------------------------------------------------
-- Step 3a: every existing 'ranking' variant becomes 'ranking_temporal' — no
-- variant loaded by the user is lost. On a fresh database this matches the 3
-- rows inserted in section 2 (the INSERT above runs first in this file, so the
-- order is the same as on SQLite where 101 then 102 both ran).
UPDATE "Gestion_supervisores".captcha_bot_templates
   SET kind = 'ranking_temporal'
 WHERE kind = 'ranking';

-- Step 3b: the three seeded 'ranking' bodies are rewritten to speak about
-- "hasta ahora" — they used to say "total del día", which is now the closing
-- message's job. Keyed by the fixed seed ids AND guarded on the exact pre-split
-- body from 101: once the user edits a variant the guard stops matching, so a
-- re-run leaves the edit alone. Without the guard this file would clobber it
-- (TRANSLATION DECISION 5).
UPDATE "Gestion_supervisores".captcha_bot_templates
   SET body = '🏁 *Ranking captcha* (parcial) — {fecha} {hora}

{ranking}

Hasta el momento: *{total}* completed entre {participantes} personas.'
 WHERE id = 'captcha-bot-tpl-ranking-1'
   AND body = '🏁 *Ranking captcha* — {fecha} {hora}

{ranking}

Total del día: *{total}* completed entre {participantes} personas.';

UPDATE "Gestion_supervisores".captcha_bot_templates
   SET body = '📊 Corte captcha de las {hora}

{ranking}

_{total} completadas hasta ahora · {participantes} participantes_'
 WHERE id = 'captcha-bot-tpl-ranking-2'
   AND body = '📊 Corte captcha de las {hora}

{ranking}

_{total} completadas · {participantes} participantes_';

UPDATE "Gestion_supervisores".captcha_bot_templates
   SET body = 'Top del momento — captcha {fecha} {hora}

{ranking}

¡Sigan así! 🚀'
 WHERE id = 'captcha-bot-tpl-ranking-3'
   AND body = 'Top del día — captcha {fecha}

{ranking}

¡Buen ritmo! 🚀';

-- Step 3c: three default variations of the new closing kind. Same
-- empty-table-only guard as section 2: ON CONFLICT (id) DO NOTHING alone does
-- not dedupe a data-copied instance, whose ids come from the live UI.
DO $seed_cierre$
BEGIN
IF NOT EXISTS (SELECT 1 FROM "Gestion_supervisores".captcha_bot_templates) THEN
INSERT INTO "Gestion_supervisores".captcha_bot_templates
    (id, kind, body, created_by, created_at, updated_at)
VALUES
  ('captcha-bot-tpl-cierre-1', 'ranking_cierre', '🔒 *Cierre captcha* — {fecha}

{ranking}

Total del día: *{total}* completed entre {participantes} personas.', NULL, '2026-01-01T00:00:10.000Z', '2026-01-01T00:00:10.000Z'),
  ('captcha-bot-tpl-cierre-2', 'ranking_cierre', '🏆 Captcha del día — cierre {hora}

{ranking}

_{total} completadas en total · {participantes} participantes_', NULL, '2026-01-01T00:00:11.000Z', '2026-01-01T00:00:11.000Z'),
  ('captcha-bot-tpl-cierre-3', 'ranking_cierre', '📋 Fin de jornada — ranking captcha {fecha}

{ranking}

¡Gracias por el esfuerzo! 👏', NULL, '2026-01-01T00:00:12.000Z', '2026-01-01T00:00:12.000Z')
ON CONFLICT (id) DO NOTHING;
END IF;
END $seed_cierre$;

-- ---------------------------------------------------------------------------
-- 4. Backfill markers reset by 103/104/105/106: EXPLICIT DECISION — NO ROWS
--    ARE TOUCHED BY THIS FILE. This section is documentation, not SQL.
-- ---------------------------------------------------------------------------
-- There is deliberately NO INSERT and NO DELETE of
-- `tracker.initiative_delivery_daily_meta` here. Why, with evidence:
--
-- (a) WHAT 103-106 RESET, EXACTLY. All four migrations end with the same
--     statement against the COMPLETION MARKER table created by 078:
--       103/104/105: DELETE ... WHERE key = 'backfill-complete'
--       106:         DELETE ... WHERE key IN ('backfill-complete',
--                                                'user-time-sheet-complete')
--     Those keys are the constants DELIVERY_DAILY_BACKFILL_KEY
--     (lib/db/backfill-delivery-daily.ts:29) and SHEET_USER_TIME_KEY
--     (lib/db/backfill-sheet-user-time.ts:19). They are READ as the guard of
--     `backfillDeliveryDaily` (backfill-delivery-daily.ts:43-52) and
--     `backfillSheetUserTimeDays` (backfill-sheet-user-time.ts:30-36), and
--     WRITTEN only after the run completes (lines 137 and 94 respectively).
--     The reset exists because each new column (first_start_at in 103,
--     sum_valid_duration in 104, the two new tables in 105/106) is populated
--     by the JS fold, and the fold would be skipped forever behind a marker
--     left over from the previous boot: the column would stay NULL.
--
-- (b) WHO READS THEM ON EACH ENGINE. The marker's only consumers are the two
--     libsql boot backfills, called from lib/db/connection.ts:102-105 inside
--     `init()` — the libsql client path — plus
--     scripts/predeploy-prod-aggregates.ts (which REFUSES to run unless
--     TURSO_DATABASE_URL is a remote libsql:// URL). The Postgres side has no
--     reader at all: `getDrizzleDb()` (lib/db/drizzle.ts:138-146) only builds
--     the client and the ORM — it runs no migration and no backfill — and
--     nothing under lib/db/repos/*-drizzle.ts or lib/db/query-switch.ts
--     mentions the meta table.
--
-- (c) THEREFORE THE RESET IS A LIBSQL-ONLY BOOTSTRAP and has no Postgres
--     equivalent to trigger: on Supabase there is no process that would fold
--     the raw deliveries into `initiative_delivery_daily`,
--     `initiative_delivery_hourly` or `initiative_user_time_days` at boot.
--     Writing `backfill-complete` here would be worse than useless — it is
--     precisely the state 103-106 were written to prevent (a marker claiming
--     completion over aggregates that were never rebuilt). Deleting the rows
--     is also forbidden by this file's idempotence rule and would falsely
--     promise a rebuild that nobody performs.
--
-- (d) SO THE CORRECT STATE FOR A NEW SUPABASE INSTANCE IS: marker table
--     EMPTY — no 'backfill-complete', no 'user-time-sheet-complete'. That is
--     exactly what the instance already has after the DDL port, and this file
--     preserves it by doing nothing: `initiative_delivery_daily_meta` is not in
--     the 60 table specs of scripts/migrate-data-to-supabase.ts, so the data
--     copy does not import markers from Turso either.
--     An absent marker keeps the door open: if a Postgres backfill is ever
--     added, "marker absent" is the correct starting condition and the reset
--     belongs IN that addition, not in a data seed written before it exists.
--
-- (e) WHAT MUST SUBSTITUTE FOR THE RESET ON POSTGRES: the aggregate tables have
--     to be POPULATED by the Postgres data path (data copy / a dedicated
--     backfill script), because the JS boot fold never runs there. That is
--     outside this file (it writes no aggregate rows) and is reported as an
--     open gap, not silently absorbed here.

-- ---------------------------------------------------------------------------
-- VERIFY (read-only — expected: 1 row / 9 rows / 0 marker rows)
-- ---------------------------------------------------------------------------
SELECT 'employee_warning_meta' AS section, count(*) AS rows
  FROM "Gestion_supervisores".employee_warning_meta
 WHERE key = 'activated_at'
UNION ALL
SELECT 'captcha_bot_templates', count(*)
  FROM "Gestion_supervisores".captcha_bot_templates
UNION ALL
SELECT 'delivery_daily_meta markers', count(*)
  FROM "Gestion_supervisores".initiative_delivery_daily_meta;
