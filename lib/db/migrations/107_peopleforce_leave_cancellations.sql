-- Desactivaciones manuales de licencias PeopleForce (107): supervisor/PM apagan
-- la validación desde /calendar (menos vacaciones). El sync diario NO toca esta
-- tabla: la licencia sigue official=1 en el espejo pero deja de bloquear y se
-- muestra marcada como desactivada. Reactivar = borrar la fila.
CREATE TABLE IF NOT EXISTS peopleforce_leave_cancellations (
  pf_id TEXT PRIMARY KEY,
  cancelled_by TEXT,
  cancelled_at TEXT NOT NULL,
  reason TEXT
);
