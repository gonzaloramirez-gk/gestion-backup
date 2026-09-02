-- Recalcular excl_end (044) — el backfill de 043 fue conservador (end_date),
-- pero los bloques CORRIDOS por feriado deben liberar los días prestados.
-- Offset de corrimiento según el día de inicio (%w: 0=dom .. 6=sáb):
--   lunes (1) → 0, martes (2) → 1, miércoles (3) → 2, resto → 0.
-- Idempotente: recalcula el mismo valor para filas ya correctas.
UPDATE vacation_blocks
SET excl_end = date(
  end_date,
  '-' || (
    CASE CAST(strftime('%w', start_date) AS INTEGER)
      WHEN 1 THEN 0
      WHEN 2 THEN 1
      WHEN 3 THEN 2
      ELSE 0
    END
  ) || ' days'
);