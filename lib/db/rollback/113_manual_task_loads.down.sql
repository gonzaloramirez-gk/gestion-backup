-- Rollback 113: carga manual de tareas no trackeadas.
DROP INDEX IF EXISTS idx_manual_task_loads_day;
DROP INDEX IF EXISTS idx_manual_task_loads_sync;
DROP TABLE IF EXISTS manual_task_loads;

DROP INDEX IF EXISTS idx_manual_load_profiles_person;
DROP TABLE IF EXISTS manual_load_profiles;
