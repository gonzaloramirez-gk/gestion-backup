-- supabase-slice-04.sql — Postgres parity DDL applied to the TEST instance.
--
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
--
-- NOTE (idx_sheet_rows_task_date): migration 030 created it as (task_id, date)
-- and 071's `CREATE INDEX IF NOT EXISTS ... (task_id, date, member_id,
-- sort_order)` was a no-op wherever 030 had already run, leaving the narrower
-- index in SQLite. The Postgres push created the 4-column superset (see
-- drizzle-schema.ts). A superset with the same leading columns serves every
-- `task_id = ? AND date = ?` seek, so no query regresses; no action needed.

-- ---------------------------------------------------------------------------
-- 1. NOCASE functional indexes
-- ---------------------------------------------------------------------------

-- members.name / members.role: replace the plain indexes of 004_member_crud.sql
-- (SQLite `COLLATE NOCASE`) with functional LOWER() indexes of the same name.
DROP INDEX IF EXISTS idx_members_name;
DROP INDEX IF EXISTS idx_members_role;
CREATE INDEX IF NOT EXISTS idx_members_name ON members (lower(name));
CREATE INDEX IF NOT EXISTS idx_members_role ON members (lower(role));

-- libsql/seguimiento.ts:105 `WHERE username = ? COLLATE NOCASE`
-- + users.ts:97/109 `ORDER BY username COLLATE NOCASE`.
CREATE INDEX IF NOT EXISTS idx_users_username_lower ON users (lower(username));

-- people.ts:178 `ORDER BY u.celula COLLATE NOCASE`.
CREATE INDEX IF NOT EXISTS idx_users_celula_lower ON users (lower(celula));

-- people.ts:72/165 `ORDER BY display_name COLLATE NOCASE`.
CREATE INDEX IF NOT EXISTS idx_people_display_name_lower ON people (lower(display_name));

-- people.ts:44 `WHERE google_email = ? COLLATE NOCASE` (the existing
-- idx_people_google_email is a case-sensitive UNIQUE, so it cannot serve this).
CREATE INDEX IF NOT EXISTS idx_people_google_email_lower ON people (lower(google_email));

-- initiatives.ts:213/226 `ORDER BY name COLLATE NOCASE`.
CREATE INDEX IF NOT EXISTS idx_initiatives_name_lower ON initiatives (lower(name));

-- task-groups.ts:87 `ORDER BY g.name COLLATE NOCASE`.
CREATE INDEX IF NOT EXISTS idx_task_groups_name_lower ON task_groups (lower(name));

-- task-assignments.ts:116/144/184 `ORDER BY b.title COLLATE NOCASE`.
CREATE INDEX IF NOT EXISTS idx_task_bank_title_lower ON task_bank (lower(title));

-- ---------------------------------------------------------------------------
-- 2. RLS deny-by-default on all 60 tables
-- ---------------------------------------------------------------------------
-- No policies are created: with RLS enabled and zero policies, every role
-- except the owner / BYPASSRLS roles is denied by default.

ALTER TABLE attendance ENABLE ROW LEVEL SECURITY;
ALTER TABLE boards ENABLE ROW LEVEL SECURITY;
ALTER TABLE check_ins ENABLE ROW LEVEL SECURITY;
ALTER TABLE daily_guardia_fun_facts ENABLE ROW LEVEL SECURITY;
ALTER TABLE daily_guardia_posts ENABLE ROW LEVEL SECURITY;
ALTER TABLE feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE gap_justifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE holiday_removals ENABLE ROW LEVEL SECURITY;
ALTER TABLE holidays ENABLE ROW LEVEL SECURITY;
ALTER TABLE holidays_cache_meta ENABLE ROW LEVEL SECURITY;
ALTER TABLE initiative_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE initiatives ENABLE ROW LEVEL SECURITY;
ALTER TABLE login_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE members ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_prefs ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE people ENABLE ROW LEVEL SECURITY;
ALTER TABLE peopleforce_leaves ENABLE ROW LEVEL SECURITY;
ALTER TABLE peopleforce_sync_meta ENABLE ROW LEVEL SECURITY;
ALTER TABLE peopleforce_unmatched ENABLE ROW LEVEL SECURITY;
ALTER TABLE person_meetings ENABLE ROW LEVEL SECURITY;
ALTER TABLE rpc_person_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE seed_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE slack_assign_greeted ENABLE ROW LEVEL SECURITY;
ALTER TABLE slack_person_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE snippets ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_bank ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_daily_stats ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_day_first_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_goals ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_group_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_open_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_progress ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_sheet_derived ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_sheet_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_sheet_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE time_off ENABLE ROW LEVEL SECURITY;
ALTER TABLE tracking_evaluations ENABLE ROW LEVEL SECURITY;
ALTER TABLE tracking_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE tracking_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE vacation_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE vacation_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE vacation_supervisor_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE vacation_supervisor_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE vacation_supervisor_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE vacation_user_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE weekend_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE weekend_board_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE weekend_channels ENABLE ROW LEVEL SECURITY;
ALTER TABLE weekend_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE weekend_manual_candidates ENABLE ROW LEVEL SECURITY;
ALTER TABLE weekend_poll_reactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE weekend_polls ENABLE ROW LEVEL SECURITY;
ALTER TABLE weekend_quotas ENABLE ROW LEVEL SECURITY;
ALTER TABLE weekend_sync_requests ENABLE ROW LEVEL SECURITY;
