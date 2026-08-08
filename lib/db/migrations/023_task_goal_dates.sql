-- 023_task_goal_dates.sql — Período fijo en los objetivos de planilla.
--
-- El rollover diario (cron 8am ART) archiva el objetivo del día anterior con
-- su período SNAPSHOTEADO y crea el nuevo del día con fechas fijas = hoy.
-- Así el histórico muestra siempre los datos de SU día, aunque la última
-- fecha con stats siga avanzando. Los objetivos viejos (sin fechas) siguen
-- usando el ancla dinámica (compatibilidad).

ALTER TABLE task_goals ADD COLUMN start_date TEXT;
ALTER TABLE task_goals ADD COLUMN end_date TEXT;
