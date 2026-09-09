-- 062: cola de sync de guaridas para el worker de la VPS.
--
-- Vercel (cuota free) NUNCA habla con Slack: el botón "Pedir sync" encola
-- una fila pending y el worker (scripts/sync-worker.ts, único que llama a
-- Slack) la consume con force=true, incluso fuera de la ventana automática
-- mié–vie. kind = scan (re-escaneo) o post (publicar encuesta).
-- payload es JSON: post guarda { channelId, text, saturdayDate, sundayDate }.
CREATE TABLE IF NOT EXISTS weekend_sync_requests (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('scan','post')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','error')),
  payload TEXT NOT NULL DEFAULT '{}',
  requested_by TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  result TEXT
);
CREATE INDEX IF NOT EXISTS idx_weekend_sync_requests_status ON weekend_sync_requests(status, created_at);
