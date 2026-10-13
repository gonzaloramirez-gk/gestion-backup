-- 104: bruto VÁLIDO por (día, iniciativa, usuario) — auditoría 2026-10-13 del
-- caso real "franco.gegon 2026-10-09": UNA entrega dejada abierta de un día
-- para el otro (63.079 s ≈ 17,5 h) inflaba `sum_duration` a 23 h 56 min en un
-- día cuya jornada real cubierta era 6 h 25 min.
--
-- El resto del modelo YA ignora los spans que cruzan la medianoche ART
-- (regla `toInterval`: timelines, gaps, `first_start_at`), pero `sum_duration`
-- sumaba todas las ganadoras. `sum_valid_duration` = Σ duración de las
-- ganadoras con span VÁLIDO (mismo `toInterval`); es el "bruto trabajado" que
-- usa /analytics. `sum_duration` queda INTACTO (paridad con consumidores
-- previos: analytics v1, promedios por tarea de initiative_user_metrics).
--
-- BACKFILL: DDL-only + reset del marcador (078) para reconstruir la tabla con
-- la columna nueva en el próximo boot (mismo patrón que la 103).
ALTER TABLE initiative_delivery_daily ADD COLUMN sum_valid_duration INTEGER NOT NULL DEFAULT 0;

DELETE FROM initiative_delivery_daily_meta WHERE key = 'backfill-complete';
