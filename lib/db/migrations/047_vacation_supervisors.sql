-- Vacaciones de SUPERVISORES (047) — self-service del propio supervisor, solo
-- visible para PM y supervisores. NO bloquea a los miembros (la célula de
-- supervisores es un dominio aparte). Aprobación SOLO PM (decisión con el
-- usuario). Sin rechazo (política vigente): pending | approved | cancelled.
CREATE TABLE vacation_supervisor_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  celula TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','cancelled')),
  cancelled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_vac_sup_req_celula ON vacation_supervisor_requests(celula, status);

CREATE TABLE vacation_supervisor_blocks (
  request_id TEXT NOT NULL REFERENCES vacation_supervisor_requests(id) ON DELETE CASCADE,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  excl_end TEXT,
  CHECK (end_date >= start_date),
  PRIMARY KEY (request_id, start_date)
);

CREATE TABLE vacation_supervisor_config (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  max_blocks INTEGER NOT NULL DEFAULT 2 CHECK (max_blocks BETWEEN 2 AND 3),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);