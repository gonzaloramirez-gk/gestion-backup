-- 087_notification_ingest_read_indexes.sql — indices chicos para polls calientes.
--
-- 1) Badge/panel de notificaciones (repos/notifications.ts):
--      WHERE read_at IS NULL AND (recipient_user_id = ? OR recipient_role = ?)
--      ORDER BY created_at DESC
--    El OR anula los indices 033 (user,created) / (role,created): cada rama
--    escanea las filas del destinatario filtrando read_at a mano. Los parciales
--    WHERE read_at IS NULL achican cada rama a solo no-leidas, y SQLite
--    resuelve el OR con multi-index (una rama por indice).
--
-- 2) Drain del worker cada 15s (repos/ingest-jobs.ts):
--      WHERE status = 'pending'
--        AND planilla NOT IN (SELECT planilla ... WHERE status = 'running')
--    idx_ingest_jobs_status (status, created_at) no cubre la subquery por
--    planilla; (status, planilla) sirve ambas ramas por status.
--
-- Solo cambian planes de acceso, nunca filas devueltas: sin cambio de
-- comportamiento posible.
--
-- Idempotent: IF NOT EXISTS es no-op si los indices ya existen.

CREATE INDEX IF NOT EXISTS idx_notifications_unread_user
  ON notifications (recipient_user_id, created_at DESC)
  WHERE read_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_notifications_unread_role
  ON notifications (recipient_role, created_at DESC)
  WHERE read_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_ingest_jobs_status_planilla
  ON ingest_jobs (status, planilla);
