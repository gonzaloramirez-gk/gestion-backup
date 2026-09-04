-- Estado diario del saludo de asignaciones por Slack (054) — NUEVA, no toca anteriores.
--
-- notifyAssignedTasks saluda UNA vez por persona y día ("¡Hola ...!") y a
-- partir de la 2da asignación del día usa variantes cortas rotando, sin
-- volver a saludar. Vercel es serverless (la memoria no persiste entre
-- invocaciones), así que el estado vive acá: una fila por (person_id, fecha
-- ART). followups cuenta cuántas notificaciones de seguimiento ya salieron
-- ese día y define la variante (followups % cantidad de variantes).
CREATE TABLE slack_assign_greeted (
  person_id TEXT NOT NULL REFERENCES people(id),
  date TEXT NOT NULL,
  followups INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (person_id, date)
);
