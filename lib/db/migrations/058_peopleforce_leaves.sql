-- 058: PeopleForce leave sync (peopleforce-leaves) — mirror tables.
--
-- Espejo PERSON-scoped de licencias oficiales de PeopleForce (REQ-1..REQ-8).
-- NUNCA se escribe en time_off: el dominio manual queda intacto (D1). Solo
-- licencias OFICIALES entran a peopleforce_leaves (official=1 defensivo);
-- las no oficiales nunca llegan a queries de producto (D3). PK = id externo
-- de PeopleForce (sin AUTOINCREMENT — D2).
CREATE TABLE peopleforce_leaves (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL,
  leave_type TEXT NOT NULL,
  starts_on TEXT NOT NULL,
  ends_on TEXT NOT NULL,
  half_day TEXT CHECK (half_day IN ('morning', 'afternoon') OR half_day IS NULL),
  official INTEGER NOT NULL DEFAULT 1 CHECK (official IN (0, 1)),
  employee_email TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (ends_on >= starts_on)
);
CREATE INDEX idx_pf_leaves_person_range ON peopleforce_leaves(person_id, starts_on, ends_on);

-- Meta del sync (day-marker ART, patrón holidays_cache_meta): last_sync, counts.
CREATE TABLE peopleforce_sync_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Empleados de PF sin match (email → google_email → person → member falló):
-- reporte PM-only (REQ-4). Una fila por leave id; el sync continúa igual.
CREATE TABLE peopleforce_unmatched (
  id TEXT PRIMARY KEY,
  employee_name TEXT NOT NULL,
  email TEXT NOT NULL,
  leave_type TEXT NOT NULL,
  starts_on TEXT NOT NULL,
  ends_on TEXT NOT NULL,
  created_at TEXT NOT NULL
);