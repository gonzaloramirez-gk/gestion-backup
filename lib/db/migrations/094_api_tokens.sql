-- 094: tokens de API externos para crear feedback (tracking records).
-- Aditiva: no toca ninguna tabla existente.
--
-- `api_tokens`: un token por supervisor (users.id). El token en claro NUNCA
-- se persiste: solo su sha256 hex (`token_hash`). `revoked_at` NULL = activo;
-- revocar es marcar la fecha, nunca borrar (auditoría).
--
-- `api_feedback_requests`: idempotencia del endpoint POST /api/feedback por
-- (user_id, idempotency_key). Un reintento con la misma key devuelve el
-- `record_id` ya creado en vez de duplicar el tracking record.
--
-- El runner saltea versiones ya aplicadas: una segunda corrida es no-op.

CREATE TABLE api_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  label TEXT,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_api_tokens_token_hash ON api_tokens(token_hash);

CREATE TABLE api_feedback_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  record_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(user_id, idempotency_key)
);
