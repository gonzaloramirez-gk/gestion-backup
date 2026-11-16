-- 122: interruptor independiente para el ranking del bot de captchas.
--
-- Hasta ahora `enabled` apagaba TODO el bot: el aviso de pendientes y los
-- cortes de ranking. Con `ranking_enabled` se puede apagar solo el ranking y
-- seguir mandando el aviso de pendientes (>umbral) como siempre.
--
-- Default 1: el comportamiento actual no cambia hasta que alguien lo apague.
-- `enabled` sigue siendo el interruptor maestro.
--
-- Rollback: lib/db/rollback/122_captcha_bot_ranking_enabled.down.sql.
ALTER TABLE captcha_bot_config
  ADD COLUMN ranking_enabled INTEGER NOT NULL DEFAULT 1;
