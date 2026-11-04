-- supabase-slice-04.sql — Postgres parity DDL applied to the TEST instance.
--
-- ===========================================================================
-- WHAT IS AUTHORITATIVE FOR WHAT (read before applying anything)
-- ===========================================================================
-- TABLE SHAPE (columns, types, indexes, constraints) is authored in
-- lib/db/drizzle-schema.ts and NOTHING ELSE. The generated migration history in
-- ./drizzle (produced by `npx drizzle-kit generate`) is the SQL rendering of
-- that file and matches the schema BY CONSTRUCTION — it also creates the
-- `tracker` schema. This file predates the generated history.
--
-- THIS FILE IS AUTHORITATIVE FOR EXACTLY TWO THINGS, because Drizzle's schema
-- language does not model either of them:
--
--   1. ROW LEVEL SECURITY (section 2 and section 4). RLS is a table property,
--      not a column, so `drizzle-kit generate` never emits it and
--      drizzle-schema.ts cannot express it. It is preserved here deliberately.
--      Deleting section 2 would silently leave all 70 tracker tables readable
--      AND writable by the anon and authenticated roles. The generated
--      migrations are not a substitute for it, and neither are they a
--      replacement for it.
--
--   2. PostgREST schema exposure (the commented step in section 5), which is a
--      role setting, not a schema property.
--
-- Sections 1 and 3 (functional NOCASE indexes, and the ten tables/seven columns
-- that were never ported) are already carried by drizzle-schema.ts and are in
-- the generated history. They are kept here because they are idempotent and
-- document WHY each index exists; treat the generated SQL as the shape of
-- record if the two ever disagree.
--
-- ===========================================================================
-- NAMESPACE: `tracker`, NOT `public`
-- ===========================================================================
-- Every table touched below is `tracker.<name>`. Two independent reasons:
--   1. The host platform already owns `public.initiatives`; tracker tables in
--      `public` would collide with objects this project does not own.
--   2. ~63 raw SQL sites in lib/services, lib/actions, lib/domain and
--      lib/db/repos reference tables UNQUALIFIED and resolve them through
--      `search_path`, which lib/db/drizzle.ts pins to `tracker` in the
--      CONNECTION STARTUP PACKET (not a session `SET`, which the transaction
--      pooler loses between transactions). Drizzle emits "tracker"."tasks";
--      the raw SQL emits `tasks`; they agree only because of that startup
--      parameter. tests/sql-namespace-boundaries.test.ts is the tripwire.
-- Full reasoning in the NAMESPACE block of scripts/supabase-slice-01.sql.
-- HOW TO APPLY: run through a direct postgres-js connection with
-- `prepare: false` (the pooler in transaction mode hangs drizzle-kit push;
-- plain idempotent DDL is safe). Or paste into the Supabase SQL Editor.
-- Idempotent: safe to re-run.
--
-- WHY THIS FILE EXISTS: `drizzle-kit push` hangs during schema introspection
-- on this pooler (pgbouncer transaction mode), so the schema-list changes are
-- applied as explicit DDL. Keep it in sync with lib/db/drizzle-schema.ts.
--
-- SCOPE:
-- 1. NOCASE parity — SQLite indexes/queries used `COLLATE NOCASE`, which the
--    Postgres translation turned into `LOWER(col)` at query time (see
--    lib/db/repos/*-drizzle.ts). A plain btree index on the bare column cannot
--    serve `LOWER(col)`, so case-insensitive reads were falling back to a
--    sequential scan / sort. Functional `LOWER(col)` indexes restore the
--    SQLite intent. Columns (source of truth: lib/db/repos/*.ts +
--    lib/db/migrations/004_member_crud.sql):
--      members.name / members.role (004 indices, recreated in place)
--      users.username, users.celula
--      people.display_name, people.google_email
--      initiatives.name, task_groups.name, task_bank.title
--    Two of them replace existing plain indexes with the exact same name
--    (idx_members_name / idx_members_role) so the names keep SQLite parity.
-- 2. RLS deny-by-default — every public table gets RLS ENABLED with NO
--    permissive policies, so anon/authenticated read and write nothing. The
--    server keeps full access because it connects as the table owner (direct
--    connection string) and/or with service_role (which has BYPASSRLS).
--    Deliberately NOT `FORCE ROW LEVEL SECURITY`: forcing would apply RLS to
--    the owner too and break the app. Verified: no client-side use of the
--    anon key anywhere (`@supabase/supabase-js` is not a dependency; the only
--    Supabase client is lib/db/supabase.ts, SERVER-ONLY, using service_role,
--    and lib/db/drizzle.ts uses the direct connection string).
-- 3. Schema completeness (slice 01) — the ten tables and seven columns that
--    live code reads/writes were never ported from SQLite, so the Supabase
--    driver raised `relation does not exist` / `column does not exist` on
--    paths that work on SQLite. Also fixes the `time_off.type` CHECK, which
--    shipped with 4 of the 5 values in lib/db/schema.ts TIME_OFF_TYPES and
--    rejected every sanction INSERT. Sources are listed per block below.
-- 4. RLS for the ten tables added in section 3 (same deny-by-default policy;
--    kept after section 3 because these tables do not exist until it runs).
--
-- NOTE (idx_sheet_rows_task_date): migration 030 created it as (task_id, date)
-- and 071's `CREATE INDEX IF NOT EXISTS ... (task_id, date, member_id,
-- sort_order)` was a no-op wherever 030 had already run, leaving the narrower
-- index in SQLite. The Postgres push created the 4-column superset (see
-- drizzle-schema.ts). A superset with the same leading columns serves every
-- `task_id = ? AND date = ?` seek, so no query regresses; no action needed.

-- The tracker namespace. Already created by the generated migrations in
-- ./drizzle; repeated here (IF NOT EXISTS) so this file also runs standalone.
-- `public` is never used — see the NAMESPACE block at the top of this file.
CREATE SCHEMA IF NOT EXISTS "Gestion_supervisores";

-- ---------------------------------------------------------------------------
-- 1. NOCASE functional indexes
-- ---------------------------------------------------------------------------

-- members.name / members.role: replace the plain indexes of 004_member_crud.sql
-- (SQLite `COLLATE NOCASE`) with functional LOWER() indexes of the same name.
DROP INDEX IF EXISTS "Gestion_supervisores".idx_members_name;
DROP INDEX IF EXISTS "Gestion_supervisores".idx_members_role;
CREATE INDEX IF NOT EXISTS idx_members_name ON "Gestion_supervisores".members (lower(name));
CREATE INDEX IF NOT EXISTS idx_members_role ON "Gestion_supervisores".members (lower(role));

-- libsql/seguimiento.ts:105 `WHERE username = ? COLLATE NOCASE`
-- + users.ts:97/109 `ORDER BY username COLLATE NOCASE`.
CREATE INDEX IF NOT EXISTS idx_users_username_lower ON "Gestion_supervisores".users (lower(username));

-- people.ts:178 `ORDER BY u.celula COLLATE NOCASE`.
CREATE INDEX IF NOT EXISTS idx_users_celula_lower ON "Gestion_supervisores".users (lower(celula));

-- people.ts:72/165 `ORDER BY display_name COLLATE NOCASE`.
CREATE INDEX IF NOT EXISTS idx_people_display_name_lower ON "Gestion_supervisores".people (lower(display_name));

-- people.ts:44 `WHERE google_email = ? COLLATE NOCASE` (the existing
-- idx_people_google_email is a case-sensitive UNIQUE, so it cannot serve this).
CREATE INDEX IF NOT EXISTS idx_people_google_email_lower ON "Gestion_supervisores".people (lower(google_email));

-- initiatives.ts:213/226 `ORDER BY name COLLATE NOCASE`.
CREATE INDEX IF NOT EXISTS idx_initiatives_name_lower ON "Gestion_supervisores".initiatives (lower(name));

-- task-groups.ts:87 `ORDER BY g.name COLLATE NOCASE`.
CREATE INDEX IF NOT EXISTS idx_task_groups_name_lower ON "Gestion_supervisores".task_groups (lower(name));

-- task-assignments.ts:116/144/184 `ORDER BY b.title COLLATE NOCASE`.
CREATE INDEX IF NOT EXISTS idx_task_bank_title_lower ON "Gestion_supervisores".task_bank (lower(title));

-- ---------------------------------------------------------------------------
-- 2. RLS deny-by-default on every tracker table
-- ---------------------------------------------------------------------------
-- No policies are created: with RLS enabled and zero policies, every role
-- except the owner / BYPASSRLS roles is denied by default.
--
-- 107-118 added tables AFTER this section was written; they are listed too so a
-- later `pgrst.db_schemas` change can never expose a tracker table without RLS.

ALTER TABLE "Gestion_supervisores".attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".attendance ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".attendance_justifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".boards ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".check_ins ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".daily_guardia_fun_facts ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".daily_guardia_posts ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".daily_words ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".events ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".gap_justifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".hints ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".holiday_removals ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".holidays ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".holidays_cache_meta ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".initiative_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".initiatives ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".league_meta ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".login_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".manual_load_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".manual_task_loads ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".members ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".notification_prefs ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".people ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".peopleforce_leave_cancellations ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".peopleforce_leaves ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".peopleforce_sync_meta ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".peopleforce_unmatched ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".person_meetings ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".players ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".plays ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".reprimands ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".rpc_person_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".schema_migrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".seed_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".slack_assign_greeted ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".slack_person_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".snippets ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".task_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".task_bank ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".task_daily_stats ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".task_day_first_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".task_goals ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".task_group_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".task_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".task_open_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".task_progress ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".task_sheet_derived ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".task_sheet_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".task_sheet_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".time_off ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".tracking_evaluations ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".tracking_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".tracking_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".users ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".vacation_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".vacation_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".vacation_supervisor_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".vacation_supervisor_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".vacation_supervisor_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".vacation_user_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".weekend_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".weekend_board_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".weekend_channels ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".weekend_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".weekend_manual_candidates ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".weekend_poll_reactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".weekend_polls ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".weekend_quotas ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".weekend_sync_requests ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- 3. Schema completeness (slice 01)
-- ---------------------------------------------------------------------------
-- WHY THIS BLOCK EXISTS: an audit proved the Postgres schema was INCOMPLETE
-- relative to the SQLite schema the app actually runs on. Ten tables and seven
-- columns that live code reads/writes every day were never ported, so the
-- Supabase driver raised `relation does not exist` / `column does not exist`
-- on code paths that work fine on SQLite. This block closes the SCHEMA gap
-- only; query/rule divergences are fixed separately.
--
-- SOURCES (SQLite, the behavioral source of truth):
--   075 + 086  task_hourly_starts
--   077        initiative_delivery_daily
--   078        initiative_delivery_daily_meta
--   079        ingest_jobs
--   080        seguimiento_prefs
--   081        tasks.max_gap_tolerance_seconds
--   082        gap_excess_buckets
--   083        gap_justifications.{anchor_kind,excess_date,excess_period}
--   084        initiative_user_metrics, initiative_daily_gap_stats
--   085        initiatives.{max_gap_tolerance_seconds,archived_at}
--   088        idx_initiative_gap_stats_schema_date
--   090        initiative_delivery_projection(+_dirty)
--   091        tasks.sheet_content_version
--   073        time_off.type CHECK widened with 'sanction'
--
-- TRANSLATION NOTES (SQLite -> Postgres):
-- 1. `TEXT` YYYY-MM-DD date columns become DATE; ISO datetime columns become
--    TIMESTAMPTZ — same rule as slices 01/02 and the drizzle-schema.ts header.
-- 2. `REAL` becomes DOUBLE PRECISION (sum_duration, avg_task_seconds,
--    avg_bache_seconds).
-- 3. SQLite `WITHOUT ROWID` has no Postgres equivalent and needs none: a
--    WITHOUT ROWID table stores rows in the PK b-tree, which is exactly what
--    Postgres' PRIMARY KEY index does for these read-only aggregates.
-- 4. `idx_initiative_delivery_daily_schema_date` carries the payload columns
--    on purpose: it is the COVERING index for the `?schema=` range scan.
-- 5. These tables are DDL-only aggregates, populated by idempotent JS boot
--    backfills (lib/db/backfill-delivery-daily.ts and friends), not by SQL
--    backfills, because the fold MUST share the read path's JS key
--    normalization (SQLite lower() is ASCII-only). No INSERT here on purpose.
-- 6. IF NOT EXISTS everywhere, so this block is safe to re-run.

-- 075 + 086: precomputed per-hour "starts" histogram. Read by
-- /services/analytics.ts, rebuilt per (task, date) by the sync writer and
-- cleared by task deletion.
CREATE TABLE IF NOT EXISTS "Gestion_supervisores".task_hourly_starts (
  task_id   text   NOT NULL,
  member_id text   NOT NULL,
  date      date   NOT NULL,
  hour      integer NOT NULL,
  starts    integer NOT NULL,
  PRIMARY KEY (task_id, member_id, date, hour)
);
CREATE INDEX IF NOT EXISTS idx_task_hourly_starts_task_date
ON "Gestion_supervisores".task_hourly_starts (task_id, date);

-- 077: daily deliveries aggregate for the /analytics platform panel.
CREATE TABLE IF NOT EXISTS "Gestion_supervisores".initiative_delivery_daily (
  art_date          date   NOT NULL,
  schema_id         text   NOT NULL,
  rpc_username      text   NOT NULL,
  done_count        integer NOT NULL,
  retry_count       integer NOT NULL,
  sum_duration      double precision NOT NULL,
  rpc_full_name     text,
  last_submitted_at timestamptz,
  PRIMARY KEY (art_date, schema_id, rpc_username)
);
-- COVERING index for the `?schema=` range scan (payload columns included).
CREATE INDEX IF NOT EXISTS idx_initiative_delivery_daily_schema_date
ON "Gestion_supervisores".initiative_delivery_daily (
    schema_id, art_date, rpc_username, done_count, retry_count,
    sum_duration, rpc_full_name, last_submitted_at
  );

-- 078: COMPLETION marker for the 077 boot backfill. A "has rows" guard is not
-- a completion signal (a partial first boot would be skipped forever), so the
-- backfill records completion here instead.
CREATE TABLE IF NOT EXISTS "Gestion_supervisores".initiative_delivery_daily_meta (
  key   text PRIMARY KEY,
  value text NOT NULL
);

-- 079: async ingest queue for Sheets pushes (worker VPS intake). Mirror of
-- weekend_sync_requests: global FIFO by created_at, per-planilla lock,
-- attempts budget for transient failures.
CREATE TABLE IF NOT EXISTS "Gestion_supervisores".ingest_jobs (
  id          text PRIMARY KEY,
  planilla    text    NOT NULL,
  payload     text    NOT NULL DEFAULT '{}',
  status      text    NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','running','done','error')),
  attempts    integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL,
  started_at  timestamptz,
  finished_at timestamptz,
  result      text
);
CREATE INDEX IF NOT EXISTS idx_ingest_jobs_status ON "Gestion_supervisores".ingest_jobs(status, created_at);

-- 080: fast initiative view per user. Single-row JSON (like notification_prefs)
-- so a save is one write with no relational queries.
CREATE TABLE IF NOT EXISTS "Gestion_supervisores".seguimiento_prefs (
  user_id      text PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  schemas_json text NOT NULL DEFAULT '[]',
  updated_at   timestamptz NOT NULL
);

-- 082: accumulated excess per (person scope, task, date, period). One bucket
-- per task is deliberate: a bucket per person would make its tasks SHARE the
-- 1 h cap. `scope_key` unifies the dual anchoring: member:<id> (sheet) and
-- person:<id> (Supabase).
CREATE TABLE IF NOT EXISTS "Gestion_supervisores".gap_excess_buckets (
  id             text PRIMARY KEY,
  scope_key      text    NOT NULL,
  task_id        text    NOT NULL,
  bucket_date    date    NOT NULL,
  period         text    NOT NULL,
  excess_seconds integer NOT NULL,
  cap_seconds    integer NOT NULL DEFAULT 3600,
  computed_at    timestamptz NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_gap_excess_buckets_key
ON "Gestion_supervisores".gap_excess_buckets (task_id, scope_key, bucket_date, period);
CREATE INDEX IF NOT EXISTS idx_gap_excess_buckets_range
ON "Gestion_supervisores".gap_excess_buckets (bucket_date, task_id);

-- 083: justified EXCESS carries its own (date, period) anchor instead of a
-- synthetic window, which would collide with the real gap keys. anchor_kind
-- separates the flows: 'window' (default; every pre-083 row and every gap row)
-- vs 'excess'. excess_date/excess_period stay NULL on 'window' rows.
ALTER TABLE "Gestion_supervisores".gap_justifications ADD COLUMN IF NOT EXISTS anchor_kind text NOT NULL DEFAULT 'window';
ALTER TABLE "Gestion_supervisores".gap_justifications ADD COLUMN IF NOT EXISTS excess_date date;
ALTER TABLE "Gestion_supervisores".gap_justifications ADD COLUMN IF NOT EXISTS excess_period text;
CREATE INDEX IF NOT EXISTS idx_gap_justifications_excess_lookup
ON "Gestion_supervisores".gap_justifications (task_id, excess_date, excess_period);

-- 081: per-task max tolerable inactivity. gap_threshold_seconds (029) is
-- DEPRECATED as the base of the gap model but NOT dropped: the 072 derived
-- payload stores it as part of its seal. DEFAULT 120 is a DDL backstop only.
ALTER TABLE "Gestion_supervisores".tasks ADD COLUMN IF NOT EXISTS max_gap_tolerance_seconds integer NOT NULL DEFAULT 120;

-- 091: semantic data version — moves only when sheet inputs/results change,
-- NOT on every operational sync like last_synced_at.
ALTER TABLE "Gestion_supervisores".tasks ADD COLUMN IF NOT EXISTS sheet_content_version integer NOT NULL DEFAULT 0;

-- 084: per-(initiative, user) supervision metrics, precomputed so the views
-- never aggregate history at render time. `source` records which side
-- produced the row ('sheet' | 'supabase').
CREATE TABLE IF NOT EXISTS "Gestion_supervisores".initiative_user_metrics (
  initiative_id    text   NOT NULL,
  user_key         text   NOT NULL,
  source           text   NOT NULL,
  tasks_done       integer NOT NULL,
  sum_task_seconds integer NOT NULL,
  avg_task_seconds double precision NOT NULL,
  bache_seconds    integer NOT NULL,
  bache_days       integer NOT NULL,
  avg_bache_seconds double precision NOT NULL,
  computed_at      timestamptz NOT NULL,
  PRIMARY KEY (initiative_id, user_key)
);

-- 084: daily Supabase gap aggregate, mirroring initiative_delivery_daily.
CREATE TABLE IF NOT EXISTS "Gestion_supervisores".initiative_daily_gap_stats (
  art_date      date   NOT NULL,
  schema_id     text   NOT NULL,
  rpc_username  text   NOT NULL,
  bache_seconds integer NOT NULL,
  bache_count   integer NOT NULL,
  computed_at   timestamptz NOT NULL,
  PRIMARY KEY (art_date, schema_id, rpc_username)
);
-- 088: listInitiativeDailyGapStats reads one initiative's full history
-- (WHERE schema_id = ? ORDER BY art_date, ...). The PK leads with art_date, so
-- this index turns a full SCAN + TEMP B-TREE into a bounded SEARCH.
CREATE INDEX IF NOT EXISTS idx_initiative_gap_stats_schema_date
ON "Gestion_supervisores".initiative_daily_gap_stats (schema_id, art_date);

-- 090: lossless, bounded read projection for delivery detail. The raw table
-- stays authoritative for sync, audit and recomputation; one JSON row holds at
-- most 256 events, avoiding both the 205k-row range read and huge JSON cells.
CREATE TABLE IF NOT EXISTS "Gestion_supervisores".initiative_delivery_projection (
  art_date    date    NOT NULL,
  schema_id   text    NOT NULL,
  rpc_username text   NOT NULL,
  chunk_index integer NOT NULL,
  event_count integer NOT NULL,
  events_json text    NOT NULL,
  PRIMARY KEY (art_date, schema_id, rpc_username, chunk_index)
);
CREATE INDEX IF NOT EXISTS idx_initiative_delivery_projection_schema_date
ON "Gestion_supervisores".initiative_delivery_projection (schema_id, art_date);

-- 090: interrupted-refresh marker. A raw write and its projection refresh are
-- separate batches, so this marker is set atomically WITH the raw write and
-- cleared atomically WITH the refresh; readers fall back to raw on an
-- interrupted refresh instead of showing stale numbers.
CREATE TABLE IF NOT EXISTS "Gestion_supervisores".initiative_delivery_projection_dirty (
  schema_id  text    NOT NULL,
  art_date   date    NOT NULL,
  generation integer NOT NULL DEFAULT 0,
  dirty      integer NOT NULL DEFAULT 1,
  PRIMARY KEY (schema_id, art_date)
);
CREATE INDEX IF NOT EXISTS idx_initiative_delivery_projection_dirty_date
ON "Gestion_supervisores".initiative_delivery_projection_dirty (art_date, dirty);

-- 085: initiative management surface. max_gap_tolerance_seconds is the base of
-- the excess model for that initiative (DEFAULT 120 is a DDL backstop, like
-- 081). archived_at is a REVERSIBLE flag, never DELETE: history
-- (initiative_deliveries, the 077/084 aggregates, the 082 buckets) is kept
-- intact and the sync skips archived initiatives.
ALTER TABLE "Gestion_supervisores".initiatives ADD COLUMN IF NOT EXISTS max_gap_tolerance_seconds integer NOT NULL DEFAULT 120;
ALTER TABLE "Gestion_supervisores".initiatives ADD COLUMN IF NOT EXISTS archived_at timestamptz;

-- 073: time_off.type must accept 5 values. The Postgres CHECK shipped with
-- only 4, so every sanction INSERT raised a check violation while
-- lib/db/repos/timeoff.ts happily writes type='sanction'. lib/db/schema.ts
-- TIME_OFF_TYPES is the source of truth; tests/drizzle-schema-parity.test.ts
-- fails if the two ever diverge again. Drop-then-add keeps this re-runnable.
ALTER TABLE "Gestion_supervisores".time_off DROP CONSTRAINT IF EXISTS time_off_type_check;
ALTER TABLE "Gestion_supervisores".time_off ADD CONSTRAINT time_off_type_check
  CHECK (type IN ('vacation', 'license', 'sickness', 'holiday', 'sanction'));

-- ---------------------------------------------------------------------------
-- 4. RLS for the tables added in section 3
-- ---------------------------------------------------------------------------
-- Same deny-by-default policy as section 2: RLS ENABLED, zero policies, so
-- anon/authenticated read and write nothing while the server keeps full access
-- (table owner / service_role). Kept as a separate block because section 2's
-- ALTERs run before section 3 creates these tables.

ALTER TABLE "Gestion_supervisores".gap_excess_buckets ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".ingest_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".initiative_daily_gap_stats ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".initiative_delivery_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".initiative_delivery_daily_meta ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".initiative_delivery_projection ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".initiative_delivery_projection_dirty ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".initiative_user_metrics ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".seguimiento_prefs ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Gestion_supervisores".task_hourly_starts ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- 5. PostgREST exposure of the `tracker` schema  (NOT auto-executed)
-- ---------------------------------------------------------------------------
-- COMMENTED ON PURPOSE. This changes a database-wide role setting, so it is an
-- explicit operator decision, not something a DDL script should do behind your
-- back. Uncomment and run it once, in the Supabase SQL Editor, when the REST API
-- (`lib/db/supabase.ts`, slices 01-02) is being pointed at `tracker` instead of
-- `public`.
--
-- WHY IT IS NEEDED: PostgREST exposes the `public` schema ONLY. A table moved
-- to `tracker` is invisible to the REST API until `pgrst.db_schemas` names it,
-- so requests would 404 with "relation does not exist" even though the table
-- exists and the direct Postgres connection can read it.
--
-- WHY THE NOTIFY: PostgREST reads its configuration at start-up and caches it.
-- Without the reload, the ALTER ROLE succeeds and the REST API keeps serving
-- the old schema list until the container restarts — the kind of change that
-- looks like it did nothing.
--
-- The two statements:
--   ALTER ROLE authenticator SET pgrst.db_schemas = 'public, tracker';
--   NOTIFY pgrst, 'reload config';
--
-- `public` stays in the list on purpose: the host platform owns objects there,
-- and removing it would break access this project does not own.
--
-- NOTE: this affects PostgREST (the REST API) ONLY. It has no effect on the
-- direct Postgres connection used by Drizzle, which addresses `tracker`
-- explicitly via `"tracker"."<table>"` and via the `search_path` startup
-- parameter in lib/db/drizzle.ts. That is why the app does not depend on it.
