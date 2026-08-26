-- 039_task_groups.sql — grupos personalizados de personas para /daily-tasks.
--
-- Owner-scoped: cada supervisor administra sus propios grupos (cross-célula),
-- tal como decide la propuesta daily-task-groups (sin grupos compartidos en
-- v1). Asignar por grupo = snapshot de personIds resuelto al momento de
-- asignar; task_assignments NO referencia al grupo (borrar grupo no toca
-- asignaciones hechas).

-- Grupo: nombre visible + dueño (users.id). UNIQUE(owner_user_id, name):
-- un supervisor no puede tener dos grupos con el mismo nombre, pero dos
-- supervisores distintos sí pueden usar el mismo nombre.
CREATE TABLE task_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE (owner_user_id, name)
);

-- Miembros = personas globales (people.id). CASCADE: borrar el grupo borra
-- sus miembros. UNIQUE (group_id, person_id): una persona no se repite.
CREATE TABLE task_group_members (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES task_groups(id) ON DELETE CASCADE,
  person_id TEXT NOT NULL REFERENCES people(id),
  created_at TEXT NOT NULL,
  UNIQUE (group_id, person_id)
);

CREATE INDEX idx_task_groups_owner ON task_groups (owner_user_id);
CREATE INDEX idx_task_group_members_group ON task_group_members (group_id);