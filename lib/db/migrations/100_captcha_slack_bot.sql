-- 100: bot de Slack para captchas — canal dedicado para aviso de pendientes y
-- ranking de completed. Aditiva: no toca ninguna tabla existente.
--
-- `captcha_bot_config`: fila única (id = 'singleton') con el canal, el umbral y
--   los horarios de los cortes de ranking. `pending_above` guarda el estado del
--   aviso edge-triggered (>umbral): avisa al cruzar y re-arma al bajar.
-- `captcha_bot_templates`: banco de plantillas por tipo ('ranking' | 'pending'),
--   editable desde la tab Bot de /captchas.
-- `captcha_bot_messages`: historial de mensajes enviados. `slot` es único para
--   la idempotencia de los cortes (YYYY-MM-DD|ranking|<corte>): un reinicio del
--   worker no vuelve a postear el mismo corte.
--
-- El runner saltea versiones ya aplicadas: una segunda corrida es no-op.

CREATE TABLE IF NOT EXISTS captcha_bot_config (
  id TEXT PRIMARY KEY,
  channel_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  pending_threshold INTEGER NOT NULL DEFAULT 10,
  pending_above INTEGER NOT NULL DEFAULT 0,
  weekday_temporal TEXT NOT NULL DEFAULT '11:15',
  weekday_cierre TEXT NOT NULL DEFAULT '17:00',
  saturday_cut TEXT NOT NULL DEFAULT '12:00',
  updated_by TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS captcha_bot_templates (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_captcha_bot_templates_kind ON captcha_bot_templates(kind);

CREATE TABLE IF NOT EXISTS captcha_bot_messages (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  slot TEXT NOT NULL,
  template_id TEXT,
  text TEXT NOT NULL,
  channel_id TEXT,
  status TEXT NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_captcha_bot_messages_slot ON captcha_bot_messages(slot);
