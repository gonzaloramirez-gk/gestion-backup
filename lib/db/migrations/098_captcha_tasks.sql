-- 098: seguimiento captcha (turker completed) — tabla cruda + estado de sync diario.
-- Aditiva: no toca ninguna tabla existente.
--
-- `captcha_tasks`: una fila por task.id del JSON externo (dedupe natural por PK).
-- `art_date` se deriva de `completed_at` (fallback `claimed_at`) en hora ART.
-- Tiempos originales en segundos float tal cual vienen.
--
-- `captcha_sync_state`: un fila por día ART con el token/cookies vigentes,
-- último tick, último resultado y conteos. Sin token del día → sin tick.
-- Los cookies se guardan en claro porque hay que reenviarlos al proveedor
-- externo (a diferencia de `api_tokens`, que solo guarda hash porque verifica
-- local). Acceso de escritura solo-supervisor vía actions.
--
-- El runner saltea versiones ya aplicadas: una segunda corrida es no-op.

CREATE TABLE IF NOT EXISTS captcha_tasks (
  id TEXT PRIMARY KEY,
  phone_id TEXT,
  host TEXT,
  provider TEXT,
  completion_reason TEXT NOT NULL DEFAULT 'unknown',
  completed_by TEXT NOT NULL DEFAULT '',
  created_at REAL,
  claimed_at REAL,
  completed_at REAL,
  art_date TEXT NOT NULL DEFAULT '',
  fetched_at TEXT NOT NULL,
  raw_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_captcha_tasks_art_date ON captcha_tasks(art_date);
CREATE INDEX IF NOT EXISTS idx_captcha_tasks_completed_by ON captcha_tasks(completed_by);
CREATE INDEX IF NOT EXISTS idx_captcha_tasks_reason ON captcha_tasks(completion_reason);

CREATE TABLE IF NOT EXISTS captcha_sync_state (
  art_date TEXT PRIMARY KEY,
  session_cookie_0 TEXT,
  session_cookie_1 TEXT,
  updated_by TEXT,
  updated_at TEXT,
  last_tick_at TEXT,
  last_status TEXT,
  last_fetched INTEGER NOT NULL DEFAULT 0,
  last_inserted INTEGER NOT NULL DEFAULT 0
);
