-- 117: apercibimientos (feature `apercibimientos`).
--
-- Un apercibimiento es un registro disciplinario, NO una ausencia: nunca
-- entra a `time_off`, así que no descuenta vacaciones, no bloquea la
-- asignación de tareas y no pinta badges de sanción en guardias/daily-tasks.
--
-- Es PERSON-SCOPED (`people.id`, no `members.id`): el registro sigue a la
-- persona en todas sus células, y el supervisor lo carga desde el calendario o
-- desde la vista dinámica del miembro, mientras que el PM lo carga y lo lee
-- desde la vista dinámica del matcheador.
--
-- `date` es una sola fecha (sin fecha de fin): un apercibimiento se emite en
-- un día, no cubre un rango.
--
-- Rollback: lib/db/rollback/117_reprimands.down.sql.
CREATE TABLE IF NOT EXISTS reprimands (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  note TEXT NOT NULL,
  created_by TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reprimands_person_date
  ON reprimands (person_id, date);
