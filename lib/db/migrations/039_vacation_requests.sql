-- Vacation requests (039) — módulo self-service de vacaciones (people).
-- Dominio NUEVO que convive con time_off sin modificarlo: acá hay flujo de
-- doble aprobación (supervisor de célula + PM), time_off es carga directa.
--
-- Ancla: member_id (unidad persona×célula, D1). celula denormalizada del
-- owner del member al alta (D5) para que el bloqueo de célula sea un
-- predicado de UNA tabla: índice (celula, start_date, end_date).
CREATE TABLE vacation_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  celula TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  blocks INTEGER NOT NULL CHECK (blocks BETWEEN 1 AND 3),
  status_supervisor TEXT NOT NULL DEFAULT 'pending' CHECK (status_supervisor IN ('pending','approved','rejected')),
  status_pm TEXT NOT NULL DEFAULT 'pending' CHECK (status_pm IN ('pending','approved','rejected')),
  rejection_reason TEXT,
  cancelled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (end_date >= start_date)
);

CREATE INDEX idx_vacation_requests_celula_dates ON vacation_requests(celula, start_date, end_date);