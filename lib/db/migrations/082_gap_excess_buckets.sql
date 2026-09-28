-- 082_gap_excess_buckets.sql — bucket de exceso por (persona, tarea, fecha, período).
--
-- POR QUÉ (rework-baches, 2026-09-23): el exceso (piezas < 10 min por encima
-- del máximo tolerable) acumula dentro de los períodos de trabajo — mañana
-- 09:15–13:00 y tarde 14:00–17:00 ART — y se TOPEA en 3600 s por período
-- (spec R2). Un bucket por (persona, tarea, fecha, período) es la decisión D1:
-- un bucket por persona compartiría el tope de 1 h entre sus tareas y
-- violaría R2 (scenario "one bucket per task"). El tope NO se arrastra al
-- otro período ni al día siguiente.
--
-- `scope_key` unifica el anclaje de origen: `member:<id>` (planilla) y
-- `person:<id>` (Supabase), espejo del doble anclaje de gap_justifications
-- (065/066). El único (task_id, scope_key, bucket_date, period) es la clave
-- natural del upsert; el índice de rango (bucket_date, task_id) sirve las
-- lecturas por día/tarea del overview.
--
-- `cap_seconds` se persiste (default 3600) para que un cambio futuro del tope
-- no reinterprete filas históricas.
--
-- Aditiva: tabla nueva, nadie la lee hasta la fase de overview/totales. El
-- runner la saltea si ya está aplicada; IF NOT EXISTS por consistencia con el
-- resto del repo.
CREATE TABLE IF NOT EXISTS gap_excess_buckets (
  id             TEXT    PRIMARY KEY,
  scope_key      TEXT    NOT NULL,
  task_id        TEXT    NOT NULL,
  bucket_date    TEXT    NOT NULL,
  period         TEXT    NOT NULL,
  excess_seconds INTEGER NOT NULL,
  cap_seconds    INTEGER NOT NULL DEFAULT 3600,
  computed_at    TEXT    NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_gap_excess_buckets_key
  ON gap_excess_buckets (task_id, scope_key, bucket_date, period);

CREATE INDEX IF NOT EXISTS idx_gap_excess_buckets_range
  ON gap_excess_buckets (bucket_date, task_id);
