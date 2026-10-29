-- 116: tiempo EFECTIVO por (día, iniciativa, usuario) — sin doble conteo entre
-- iniciativas.
--
-- Contexto (reporte IRM 2026-10-28): una entrega deriva su inicio como
-- `submitted_at − duration_seconds`. Si la tarea quedó abierta mientras la
-- persona entregaba en otra iniciativa, ese tramo se superpone con el de la
-- otra y el mismo minuto se cuenta dos veces. Caso auditado 20/10
-- (`ext_gusalced`): Search 1P arrancaba 10:57 con 3 h 50 de duración mientras
-- entregaba en M6 → 26.842 s netos contra 19.837 s reales.
--
-- Las columnas crudas (`union_seconds`, `intervals_json`, `net_seconds`,
-- `net_intervals_json`) NO cambian de semántica: son el registro tal cual llega.
-- Las nuevas son el MISMO cálculo con el inicio de cada entrega recortado al
-- fin de la última entrega de esa persona en el día (cualquier iniciativa) y
-- con los tramos fusionados en milisegundos antes de redondear.
--
-- Alcance: solo plataforma (`source = 'supabase'`). La planilla registra
-- `timestamp_start` real y sus claves son `memberId`, no username: sus filas
-- quedan en NULL y los lectores caen a las crudas.
--
-- NULL = "todavía no calculado" (filas previas a esta migración). El lector
-- deriva del crudo cuando falta, así el fix no depende del backfill. El script
-- `scripts/backfill-user-day-effective.ts` completa el histórico.
--
-- Rollback: lib/db/rollback/116_initiative_user_time_effective.down.sql.
ALTER TABLE initiative_user_time_days ADD COLUMN effective_union_seconds INTEGER;
ALTER TABLE initiative_user_time_days ADD COLUMN effective_intervals_json TEXT;
ALTER TABLE initiative_user_time_days ADD COLUMN net_effective_seconds INTEGER;
ALTER TABLE initiative_user_time_days ADD COLUMN net_effective_intervals_json TEXT;

-- Cola del backfill: solo filas pendientes (partial index, barato).
CREATE INDEX IF NOT EXISTS idx_initiative_user_time_days_effective_pending
  ON initiative_user_time_days (source, art_date)
  WHERE net_effective_seconds IS NULL;
