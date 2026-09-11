-- 067: estado autoritativo del tablero de guardias (server-authoritative).
--
-- UNA fila por tablero (`id`): payload JSON con las filas posicionales
-- (`{sab, dom}`) y los flags on-duty (`fecha|clave`), más una revisión
-- monótona que el cliente usa para detectar cambios por polling.
--
-- El tablero deja de converger por ops cliente-a-cliente (LWW con índices
-- calculados localmente, que producía duplicados y celdas pisadas): ahora el
-- servidor es la única autoridad y aplica cada op con CAS por `revision`.
--
-- Aditiva: no toca `weekend_drafts` ni `weekend_assignments`.
CREATE TABLE IF NOT EXISTS weekend_board_state (
  id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
