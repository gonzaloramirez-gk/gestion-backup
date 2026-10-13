-- 102: separa las plantillas de ranking en TEMPORAL y CIERRE.
-- Aditiva. Las plantillas 'ranking' existentes pasan a 'ranking_temporal'
-- (no se pierde ninguna variante cargada) y se agregan 3 variaciones default
-- de 'ranking_cierre'. Las 3 temporales seedeadas por 101 se reescriben para
-- hablar de "hasta ahora" (antes decían "total del día").
--
-- Idempotente: el runner saltea versiones ya aplicadas; los INSERT OR IGNORE
-- por id fijo no duplican.

UPDATE captcha_bot_templates SET kind = 'ranking_temporal' WHERE kind = 'ranking';

UPDATE captcha_bot_templates SET body = '🏁 *Ranking captcha* (parcial) — {fecha} {hora}

{ranking}

Hasta el momento: *{total}* completed entre {participantes} personas.' WHERE id = 'captcha-bot-tpl-ranking-1';

UPDATE captcha_bot_templates SET body = '📊 Corte captcha de las {hora}

{ranking}

_{total} completadas hasta ahora · {participantes} participantes_' WHERE id = 'captcha-bot-tpl-ranking-2';

UPDATE captcha_bot_templates SET body = 'Top del momento — captcha {fecha} {hora}

{ranking}

¡Sigan así! 🚀' WHERE id = 'captcha-bot-tpl-ranking-3';

INSERT OR IGNORE INTO captcha_bot_templates (id, kind, body, created_by, created_at, updated_at) VALUES
  ('captcha-bot-tpl-cierre-1', 'ranking_cierre', '🔒 *Cierre captcha* — {fecha}

{ranking}

Total del día: *{total}* completed entre {participantes} personas.', NULL, '2026-01-01T00:00:10.000Z', '2026-01-01T00:00:10.000Z'),
  ('captcha-bot-tpl-cierre-2', 'ranking_cierre', '🏆 Captcha del día — cierre {hora}

{ranking}

_{total} completadas en total · {participantes} participantes_', NULL, '2026-01-01T00:00:11.000Z', '2026-01-01T00:00:11.000Z'),
  ('captcha-bot-tpl-cierre-3', 'ranking_cierre', '📋 Fin de jornada — ranking captcha {fecha}

{ranking}

¡Gracias por el esfuerzo! 👏', NULL, '2026-01-01T00:00:12.000Z', '2026-01-01T00:00:12.000Z');
