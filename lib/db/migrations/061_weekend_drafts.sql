-- 061: borrador persistido de guaridas — sobrevive a la recarga.
--
-- El vivo efímero (VPS/Soketi) se pierde al recargar si nadie guardó. Esta
-- tabla guarda UNA fila por fin de semana (weekend_key = sabado|domingo) con
-- el último borrador (payload JSON + quién/cuándo). Las asignaciones REALES
-- siguen solo en weekend_assignments vía Guardar; el borrador es solo una
-- sugerencia que el tablero ofrece con "Borrador de X sin guardar" y se
-- limpia con el próximo Guardar.
CREATE TABLE IF NOT EXISTS weekend_drafts (
  weekend_key TEXT PRIMARY KEY,
  saturday_date TEXT NOT NULL,
  sunday_date TEXT NOT NULL,
  payload TEXT NOT NULL,
  updated_by TEXT,
  updated_by_name TEXT,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_weekend_drafts_dates ON weekend_drafts(saturday_date, sunday_date);
