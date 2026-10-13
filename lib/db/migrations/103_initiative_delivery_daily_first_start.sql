-- 103: primera hora de INICIO por (día, iniciativa, usuario) en el agregado
-- `initiative_delivery_daily` — para el "horario típico" de /analytics.
--
-- POR QUÉ: la vista nueva de analíticas muestra, por usuario y por día, la hora
-- de inicio de su PRIMERA tarea de la iniciativa ese día (promediada sobre el
-- histórico completo). Calcularla al render exigiría escanear
-- `initiative_deliveries` (principio M1.3: las vistas no agregan histórico).
-- El agregado diario ya se mantiene por el fold compartido (077/078), así que
-- el inicio viaja con él: `first_start_at` = ISO del MIN(submitted_at −
-- duration_seconds) de las entregas ganadoras, con la misma regla que
-- `toInterval` (un span que cruza la medianoche ART no cuenta). La hora de FIN
-- se lee del ya existente `last_submitted_at` (MAX submitted_at de las
-- ganadoras) — normalizado a ISO por el mismo fold.
--
-- BACKFILL: DDL-only + reset del marcador (078) para que el boot siguiente
-- reconstruya TODA la tabla con la columna nueva (mismo patrón que el alta
-- inicial: si el marcador quedara, el guard saltearía el rebuild y la columna
-- quedaría NULL para siempre).
ALTER TABLE initiative_delivery_daily ADD COLUMN first_start_at TEXT;

DELETE FROM initiative_delivery_daily_meta WHERE key = 'backfill-complete';
