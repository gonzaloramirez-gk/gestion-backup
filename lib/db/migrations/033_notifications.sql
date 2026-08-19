-- 033_notifications.sql — notificaciones in-app (auto-notifications, Fase 1).
--
-- Tabla base de notificaciones: una fila por destinatario (usuario o rol).
-- El CHECK garantiza exactamente UNO de recipient_user_id / recipient_role
-- (nunca ambos, nunca ninguno). La entrega es idempotente vía unique_key
-- UNIQUE (INSERT ... ON CONFLICT DO NOTHING): la misma señal + audiencia
-- nunca re-notifica, y los detectores fire-and-forget pueden reintentar sin
-- riesgo. read_at NULL = no leída; created_at = orden de presentación.

CREATE TABLE notifications (
  id TEXT PRIMARY KEY,
  recipient_user_id TEXT REFERENCES users(id),
  recipient_role TEXT CHECK (recipient_role IN ('supervisor','pm')),
  type TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('info','warning','critical')),
  metadata TEXT NOT NULL DEFAULT '{}',
  unique_key TEXT NOT NULL UNIQUE,
  read_at TEXT,
  created_at TEXT NOT NULL,
  CHECK ((recipient_user_id IS NULL) <> (recipient_role IS NULL))
);

-- Consulta por destinatario usuario + fecha (badge/panel del supervisor).
CREATE INDEX idx_notifications_user_created ON notifications (recipient_user_id, created_at DESC);
-- Consulta por destinatario rol + fecha (notifs dirigidas a todo un rol).
CREATE INDEX idx_notifications_role_created ON notifications (recipient_role, created_at DESC);
