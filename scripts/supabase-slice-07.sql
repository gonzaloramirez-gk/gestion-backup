-- ===========================================================================
-- supabase-slice-07.sql — lectura de entregas de la plataforma SIN duplicar
-- ===========================================================================
--
-- WHAT THIS IS
-- A range-shaped wrapper over `public.get_task_times_from_schema`. The platform
-- RPC takes ONE day plus a time window; the tracker needs arbitrary ranges
-- (a day, a week, a month) for the bache engine and analytics.
--
-- WHY IT EXISTS
-- `initiative_deliveries` (the 700k-row local copy) is being retired. Callers
-- that need the raw deliveries read THIS function instead. Nothing is stored:
-- the rows are produced on demand from the platform's own tables.
--
-- HOW IT STAYS SAFE
--   * `security invoker`: it does not elevate privileges. The caller needs
--     EXECUTE on the platform RPC, which is granted to PUBLIC by default.
--   * `set search_path = ''`: every reference is schema-qualified, so a
--     malicious or accidental `search_path` cannot redirect the dynamic read.
--   * It does NOT read `dynamic_data` directly: the platform RPC already
--     resolves the physical table and joins `auth_custom.profiles`. One
--     implementation, no duplicated mapping.
--
-- THE DAY BOUNDARY
-- The platform RPC compares `completed_at >= p_date + p_start_time` and
-- `< p_date + p_end_time`, in America/Argentina/Buenos_Aires. Using
-- `time '24:00'` as the end makes the window exactly `[day 00:00, day+1 00:00)`
-- with no overlap and no missing microsecond, so consecutive days are contiguous.
--
-- PERFORMANCE
-- One platform call per day per initiative. A month is ~30 calls inside one
-- statement. That is the cost of not duplicating 700k rows; measure before
-- using it for a whole-year range.
--
-- ORDER
-- After slice-01..06. It creates one function and touches no table.
-- ===========================================================================

create or replace function "Gestion_supervisores".platform_deliveries(
  p_schema_id uuid,
  p_from date,
  p_to date
)
returns table (
  status text,
  assignee_id uuid,
  assignee_full_name text,
  assignee_username text,
  captured_at timestamp with time zone,
  completed_at timestamp with time zone,
  table_name text
)
language sql
stable
security invoker
set search_path = ''
as $$
  select r.*
  from generate_series(p_from, p_to, interval '1 day') as d(day)
  cross join lateral public.get_task_times_from_schema(
    p_schema_id,
    d.day::date,
    time '00:00',
    time '24:00'
  ) r
$$;

comment on function "Gestion_supervisores".platform_deliveries(uuid, date, date) is
  'Entregas de una iniciativa para un rango de dias ART, leidas de la plataforma sin copiarlas. Reemplaza initiative_deliveries.';

-- ---------------------------------------------------------------------------
-- VERIFICACION (correr despues; reemplazar el uuid por una iniciativa activa)
-- ---------------------------------------------------------------------------
-- select count(*), min(completed_at), max(completed_at)
--   from "Gestion_supervisores".platform_deliveries(
--     '5c4394e4-558e-4460-98aa-47c4ae6f1fbb'::uuid,
--     current_date - 1,
--     current_date
--   );
--
-- -- Comparacion contra la copia vieja (mientras exista):
-- select count(*) from "Gestion_supervisores".initiative_deliveries
--  where schema_id = '5c4394e4-558e-4460-98aa-47c4ae6f1fbb'
--    and art_date between current_date - 1 and current_date;
