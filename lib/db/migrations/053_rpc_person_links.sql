-- Vínculos manuales RPC → persona (053) — NUEVA, no toca 049/050/051/052 (ya aplicadas).
--
-- El matching automático (email exacto → nombre canónico, ver
-- lib/services/seguimiento.ts) no cubre usuarios RPC con username externo
-- (p. ej. `ext_agtempor`) ni homónimos: el supervisor los vincula a mano
-- desde la card "Sin vincular" de /seguimiento y el vínculo prevalece sobre
-- el automático (se consulta PRIMERO en matchRpcUser/preloadRpcMatches).
--
-- Una fila por rpc_username NORMALIZADO (trim + lowercase, igual que el
-- groupBy del reporte y rpcEmailOf): la PK evita duplicados por casing
-- (`Ext_AgTempor` vs `ext_agtempor` son el mismo vínculo). person_id apunta
-- a people(id) — NUNCA se pisa people.google_email (el vínculo manual no
-- toca la identidad de la persona, solo el mapeo RPC→persona).
CREATE TABLE rpc_person_links (
  rpc_username TEXT PRIMARY KEY,
  person_id TEXT NOT NULL REFERENCES people(id),
  created_by TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rpc_person_links_person ON rpc_person_links(person_id);
