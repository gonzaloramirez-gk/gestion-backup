-- 099: vínculo manual de emails captcha → persona (espejo de rpc_person_links).
-- Aditiva: no toca ninguna tabla existente.
--
-- Clave = email normalizado (trim + lower, igual que el groupBy del reporte).
-- Prevalece sobre el match automático por email. Solo escribe el supervisor.
-- El runner saltea versiones ya aplicadas: una segunda corrida es no-op.

CREATE TABLE IF NOT EXISTS captcha_email_links (
  email TEXT PRIMARY KEY,
  person_id TEXT NOT NULL,
  created_by TEXT,
  created_at TEXT NOT NULL
);
