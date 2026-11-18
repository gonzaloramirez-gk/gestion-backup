-- ===========================================================================
-- supabase-slice-08.sql — manual_task_loads visible para el IRM
-- ===========================================================================
--
-- WHAT THIS IS
-- Una vista en `irm_lectura` sobre "Gestion_supervisores".manual_task_loads,
-- con SELECT para `irm_ro`. Hoy el IRM no ve esa tabla, y desde el 31/10 las
-- tareas de T&B viven solo ahí: por eso sus días figuran sin datos.
--
-- WHY A VIEW AND NOT A GRANT ON THE TABLE
-- `irm_ro` no tiene USAGE sobre el schema del tracker: solo ve `irm_lectura`.
-- La vista corre con los privilegios del dueño (postgres), así que el rol lee
-- el resultado sin poder nombrar la tabla base. Es el mismo patrón que las
-- otras vistas del IRM.
--
-- COLUMNS
-- Solo las de negocio. El outbox hacia Google Sheets (sync_status,
-- sync_started_at, sync_attempts, sheet_row, last_error, synced_at) y el
-- `client_event_id` quedan afuera: son estado interno del drain, no datos.
--
-- SEMANTICS (contrato para el IRM)
-- - Una fila por persona + día ART + bu/track/activity (UNIQUE en la tabla).
--   Es el TOTAL del día; no hay varias filas que se sumen.
-- - `work_date` es el día trabajado.
-- - La carga se hace siempre para HOY: el service usa `toArgDate(now)`, no hay
--   backdating. Una corrección del mismo día actualiza la misma fila.
-- - No hay borrado lógico ni borrado físico desde la app: solo upsert. Una
--   corrección se detecta por `updated_at`.
-- - `person_id` es `people.id` (expuesto como `people` en `irm_lectura`).
--
-- PERFORMANCE
-- `idx_manual_task_loads_day` sobre (`work_date`) ya existe, así que el filtro
-- por rango de fechas usa ese índice.
--
-- ROLLBACK
--   drop view if exists irm_lectura.manual_task_loads;
-- ===========================================================================

create or replace view irm_lectura.manual_task_loads as
select
  id,
  person_id,
  work_date,
  team_owner,
  bu,
  track,
  activity,
  quantity,
  found,
  not_found,
  hard_match,
  soft_match,
  no_match,
  created_at,
  updated_at
from "Gestion_supervisores".manual_task_loads;

comment on view irm_lectura.manual_task_loads is
  'Carga manual de tareas no trackeadas (T&B y otras). Una fila por persona, dia ART e iniciativa; es el total del dia.';

grant select on irm_lectura.manual_task_loads to irm_ro;

-- ---------------------------------------------------------------------------
-- VERIFICACION (correr despues, como irm_ro)
-- ---------------------------------------------------------------------------
-- select work_date, person_id, bu, track, activity, quantity
--   from irm_lectura.manual_task_loads
--  where work_date between current_date - 7 and current_date
--  order by work_date desc
--  limit 20;
