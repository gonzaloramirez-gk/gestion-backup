-- 114: tiempo NETO por (día, iniciativa, usuario) — descuenta almuerzo y breaks.
--
-- Contexto (reporte 2026-10-21): `union_seconds` es la unión de los tramos de
-- actividad e INCLUYE el almuerzo (12:55–14:05, con gracia) y los breaks fijos
-- (11:00–11:15 y 16:00–16:15). Caso auditado: 29/09, Tag New Selection Legacy,
-- un tramo 12:58→14:06 sumaba la hora de almuerzo completa → jornadas de +7:30.
--
-- `net_seconds` / `net_intervals_json` son el MISMO cálculo de unión pero
-- restando esas ventanas, con la lógica canónica de baches
-- (`LUNCH_GRACE_*` + `BREAK_WINDOWS_SEC` en lib/domain/baches.ts).
--
-- NULL = "todavía no calculado" (filas previas a esta migración). El lector
-- deriva el neto desde `intervals_json` cuando falta, así el fix no depende de
-- que el backfill haya corrido. El script `scripts/backfill-user-day-net.ts`
-- completa la columna desde el 01/09.
--
-- Rollback: lib/db/rollback/114_initiative_user_time_net.down.sql.
ALTER TABLE initiative_user_time_days ADD COLUMN net_seconds INTEGER;
ALTER TABLE initiative_user_time_days ADD COLUMN net_intervals_json TEXT;

-- Cola del backfill: solo filas pendientes (partial index, barato).
CREATE INDEX IF NOT EXISTS idx_initiative_user_time_days_net_pending
  ON initiative_user_time_days (source, art_date)
  WHERE net_seconds IS NULL;
