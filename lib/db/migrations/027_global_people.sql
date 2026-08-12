-- 027_global_people.sql — identidad global de personas.
--
-- Una persona física puede rotar entre células (M6, Shipping, Ignaweb). Su
-- id canónico es el nombre normalizado ("juan.perez"). La tabla `people`
-- guarda esa identidad; cada member apunta a su persona vía
-- members.person_id (nullable: los homónimos de la MISMA célula quedan NULL
-- → resolución manual).
--
-- Invariante: a lo sumo UN member por (persona, célula), garantizado por el
-- índice parcial UNIQUE. El backfill de datos corre desde
-- lib/db/backfill-people.ts en el boot, NO acá: SQLite no puede quitar
-- acentos y el backfill reusa normalizePersonName (fuente única de verdad).

CREATE TABLE people (
  id TEXT PRIMARY KEY,
  canonical_name TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_people_canonical ON people (canonical_name);

ALTER TABLE members ADD COLUMN person_id TEXT REFERENCES people (id);

-- Invariante de identidad: mismo (persona, célula) → un solo member.
CREATE UNIQUE INDEX idx_members_person_celula
  ON members (person_id, user_id)
  WHERE person_id IS NOT NULL;

-- tasks.user_id → created_by: la tarea deja de pertenecer a un tenant; el
-- creador queda como auditoría y el auto-match del sync lo usa para scoping
-- por célula. El índice se recrea con el nombre nuevo.
DROP INDEX idx_tasks_user;
ALTER TABLE tasks RENAME COLUMN user_id TO created_by;
CREATE INDEX idx_tasks_created_by ON tasks (created_by);
