-- 101: seed del banco de plantillas del bot de captchas (3 variaciones por
-- tipo: 'ranking' y 'pending'). Aditiva e idempotente: ids fijos + INSERT OR
-- IGNORE, así una segunda corrida es no-op y NUNCA pisa ediciones del usuario.
--
-- Corre UNA sola vez (el runner saltea versiones ya aplicadas). Después el
-- banco vive en la BD: la tab Bot permite editar, agregar o borrar variantes y
-- el bot no vuelve a inyectar defaults.
--
-- Variables: ranking {fecha} {hora} {ranking} {total} {participantes};
-- pending {fecha} {hora} {pendientes} {umbral}.

INSERT OR IGNORE INTO captcha_bot_templates (id, kind, body, created_by, created_at, updated_at) VALUES
  ('captcha-bot-tpl-ranking-1', 'ranking', '🏁 *Ranking captcha* — {fecha} {hora}

{ranking}

Total del día: *{total}* completed entre {participantes} personas.', NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
  ('captcha-bot-tpl-ranking-2', 'ranking', '📊 Corte captcha de las {hora}

{ranking}

_{total} completadas · {participantes} participantes_', NULL, '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:01.000Z'),
  ('captcha-bot-tpl-ranking-3', 'ranking', 'Top del día — captcha {fecha}

{ranking}

¡Buen ritmo! 🚀', NULL, '2026-01-01T00:00:02.000Z', '2026-01-01T00:00:02.000Z'),
  ('captcha-bot-tpl-pending-1', 'pending', '⚠️ *Captcha*: hay *{pendientes}* tareas pendientes (umbral {umbral}). Hora: {hora}.', NULL, '2026-01-01T00:00:03.000Z', '2026-01-01T00:00:03.000Z'),
  ('captcha-bot-tpl-pending-2', 'pending', '🚨 Se acumularon *{pendientes}* captchas sin tomar a las {hora} (más de {umbral}).', NULL, '2026-01-01T00:00:04.000Z', '2026-01-01T00:00:04.000Z'),
  ('captcha-bot-tpl-pending-3', 'pending', 'Ojo: la cola de captcha está en *{pendientes}* pendientes ({fecha} {hora}).', NULL, '2026-01-01T00:00:05.000Z', '2026-01-01T00:00:05.000Z');
