-- 123: roll-up diario del crudo de captcha (`captcha_user_day_stats`).
--
-- `captcha_tasks` crece ~7 MB/semana y no tenía retención. A partir de acá el
-- crudo se conserva 14 días y lo anterior lo sirve este agregado, una fila por
-- (día ART, email). Tiene que reproducir EXACTAMENTE lo que hoy calcula la UI
-- desde las tareas: conteos por motivo, primera/última hora y los dos
-- histogramas de 30 min (el de la página filtra classify=completed; el del
-- diálogo cuenta cualquier completed_at).
--
-- Los promedios (espera/resuelve) NO se persisten: se derivan en caliente
-- mientras la ventana todavía tiene crudo. Para días que sólo viven en el
-- roll-up la UI muestra "—".
--
-- Se escribe desde el job semanal `captcha-rollup` (viernes, post-jornada) y
-- se puede correr a mano con scripts/captcha-rollup.ts.
--
-- Rollback: lib/db/rollback/123_captcha_user_day_stats.down.sql.
CREATE TABLE IF NOT EXISTS captcha_user_day_stats (
  art_date TEXT NOT NULL,
  email TEXT NOT NULL,
  taken INTEGER NOT NULL DEFAULT 0,
  completed INTEGER NOT NULL DEFAULT 0,
  timed_out INTEGER NOT NULL DEFAULT 0,
  banned INTEGER NOT NULL DEFAULT 0,
  other INTEGER NOT NULL DEFAULT 0,
  reason_counts TEXT NOT NULL DEFAULT '{}',
  first_claimed_at TEXT,
  first_completed_at TEXT,
  last_completed_at TEXT,
  half_hour_completed TEXT NOT NULL DEFAULT '[]',
  half_hour_any TEXT NOT NULL DEFAULT '[]',
  computed_at TEXT NOT NULL,
  PRIMARY KEY (art_date, email)
);
