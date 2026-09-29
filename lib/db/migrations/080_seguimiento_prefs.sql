-- Vista rápida de iniciativas por usuario (/seguimiento y /pm/seguimiento).
-- Una fila por usuario; schemas_json es la lista ordenada de pills VISIBLES
-- (favoritos: valores del filtro ?schema= — schema_id de plataforma o id de
-- tarea de planilla pura — en el orden del usuario). El filtrado sigue siendo
-- single-select: esto solo decide QUÉ pills muestra la fila, nunca concatena
-- iniciativas en la vista.
-- Single-row JSON (igual que notification_prefs): 1 write por guardado,
-- sin queries relacionales — la vista rápida es una lista corta, no un modelo.
CREATE TABLE seguimiento_prefs (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  schemas_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL
);
