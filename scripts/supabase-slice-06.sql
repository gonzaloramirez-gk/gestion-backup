-- ===========================================================================
-- supabase-slice-06.sql — extensions for the scheduled / event-driven work
-- ===========================================================================
--
-- WHAT THIS IS FOR
-- The tracker's periodic jobs (and any future database webhooks) need three
-- Postgres extensions:
--
--   pg_cron             schedules SQL or an HTTP call inside the database.
--                       Replaces the worker's pure-SQL loops (rollover,
--                       platform sync, gap alerts).
--   pg_net              outbound HTTP from SQL, asynchronous: the request
--                       starts AFTER the transaction commits, so it never
--                       blocks an insert. Database Webhooks are built on it.
--   pg_stat_statements  per-statement execution stats. This is the only way to
--                       find the slow query on a managed instance without shell
--                       access.
--
-- WHEN TO APPLY
-- Optional, and independent of the data cutover: applying this slice does not
-- change any table or any existing behaviour. Apply it when you start moving
-- worker jobs into Supabase, or when you need to diagnose slow queries.
--
-- ORDER
-- After slice-01..05. It touches no tracker table.
--
-- IDEMPOTENT
-- Every statement is `IF NOT EXISTS`, so re-running is a no-op.
--
-- WHAT IT DOES NOT DO
-- It does not create any job, any webhook, or any policy. Creating the jobs is
-- a separate, explicit decision per task.
-- ===========================================================================

-- pg_cron: the job registry lives in the `cron` schema.
create extension if not exists pg_cron;

-- pg_net: Supabase installs extensions in the `extensions` schema by default.
-- Declaring the schema keeps the functions where the platform expects them.
create extension if not exists pg_net with schema extensions;

-- pg_stat_statements: query text + timing per normalized statement.
create extension if not exists pg_stat_statements with schema extensions;

-- ---------------------------------------------------------------------------
-- VERIFICATION (run after the statements above; all three must return rows)
-- ---------------------------------------------------------------------------
-- select extname, extversion, nspname
--   from pg_extension e join pg_namespace n on n.oid = e.extnamespace
--  where extname in ('pg_cron','pg_net','pg_stat_statements');
--
-- select jobid, schedule, command, active from cron.job;
--
-- select query, calls, mean_exec_time
--   from extensions.pg_stat_statements
--  order by mean_exec_time desc
--  limit 10;

-- ---------------------------------------------------------------------------
-- NOTES / GOTCHAS
-- ---------------------------------------------------------------------------
-- * A cron job runs with the privileges of the role that schedules it. Schedule
--   them as the owner, not as `anon`.
-- * pg_net is fire-and-forget: it records the response in `net._http_response`
--   (kept ~6 hours) and NEVER retries. Any notification that must not be lost
--   needs an outbox table plus a cron that retries from it.
-- * Supabase recommends no more than 8 concurrent cron jobs, and each job
--   should stay under ~10 minutes.
-- * If your plan does not allow an extension, the statement fails loudly. That
--   is deliberate: a silent skip would leave a scheduled job pointing at a
--   function that does not exist.
