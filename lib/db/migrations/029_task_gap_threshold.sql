-- 029_task_gap_threshold.sql — umbral de bache configurable por tarea.
--
-- MIN_GAP_SECONDS era global (2 min). Cada tarea puede definir su propio
-- umbral: las tareas de ritmo rápido (tag_dataset, tareas de segundos)
-- usan 1 min; M6 mantiene 2 min. Default 120s — comportamiento actual.

ALTER TABLE tasks ADD COLUMN gap_threshold_seconds INTEGER NOT NULL DEFAULT 120;
