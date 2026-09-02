-- Vacation blocks (042) — modelo MULTI-BLOQUE (regla confirmada): un pedido
-- contiene 1..max_blocks bloques de 7 días, consecutivos (semanas adyacentes)
-- o salteados (distintas semanas/meses).
--
-- Decisión de schema: TABLA HIJA normalizada (en vez de columnas por bloque):
--  - El predicado de solapamiento de célula (race, VR-5) es un solo scan
--    sobre bloques JOIN pedidos, sin COALESCE de columnas fijas.
--  - La regla de 30 días (VR-9) es per-bloque por naturaleza.
--  - Renderizar N bloques en calendario/listas no requiere columnas fijas.
-- La PK (request_id, start_date) garantiza que un pedido no repita semana.
--
-- vacation_requests.start_date/end_date siguen existiendo como ENVOLVENTE
-- (min/max de los bloques) para ordenar y mostrar; el bloqueo de célula ya
-- NO usa esa envolvente: usa vacation_blocks.
CREATE TABLE vacation_blocks (
  request_id TEXT NOT NULL REFERENCES vacation_requests(id) ON DELETE CASCADE,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  CHECK (end_date >= start_date),
  PRIMARY KEY (request_id, start_date)
);

-- El índice viejo de la request (celula, start_date, end_date) quedó obsoleto
-- para solapamiento (los rangos viven en vacation_blocks): se reemplaza por
-- índices sobre bloques.
DROP INDEX IF EXISTS idx_vacation_requests_celula_dates;

CREATE INDEX idx_vacation_blocks_dates ON vacation_blocks(start_date, end_date);
CREATE INDEX idx_vacation_blocks_request ON vacation_blocks(request_id);