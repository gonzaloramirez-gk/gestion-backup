-- 063: parte diario de guardia para supervisores (worker VPS, sin UI).
--
-- El worker publica una vez por día hábil (lun–vie ART) el parte de guardia +
-- células de Ignaweb + dato curioso. La rotación es determinística por código
-- (ancla 2026-09-10) y esta tabla guarda lo efectivamente calculado/enviado.
-- Sábado y domingo no generan filas ni avanzan la rotación.
CREATE TABLE IF NOT EXISTS daily_guardia_fun_facts (
  id TEXT PRIMARY KEY,
  fact_text TEXT NOT NULL,
  fact_hash TEXT NOT NULL UNIQUE,
  lang TEXT NOT NULL DEFAULT 'es',
  source TEXT,
  first_seen_at TEXT NOT NULL,
  last_used_at TEXT,
  use_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_daily_guardia_fun_facts_last_used ON daily_guardia_fun_facts(last_used_at);

CREATE TABLE IF NOT EXISTS daily_guardia_posts (
  calendar_date TEXT PRIMARY KEY,
  business_day_index INTEGER NOT NULL,
  supers_group_key TEXT NOT NULL,
  supers_label TEXT NOT NULL,
  ignaweb_group_key TEXT NOT NULL,
  ignaweb_label TEXT NOT NULL,
  fun_fact_id TEXT,
  slack_channel_id TEXT NOT NULL,
  slack_ts TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','posted','skipped','error')),
  error TEXT,
  rendered_text TEXT,
  requested_by TEXT NOT NULL DEFAULT 'worker',
  created_at TEXT NOT NULL,
  posted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_daily_guardia_posts_status ON daily_guardia_posts(status);
