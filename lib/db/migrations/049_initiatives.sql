-- Catálogo de iniciativas de seguimiento (049).
--
-- Una fila por iniciativa (schema_id de la RPC get_initiative_task_times).
-- La RPC puede traer VARIOS tracks/bu por iniciativa en distintas filas de
-- entrega; el catálogo guarda los de la PRIMERA entrega vista (first-wins) y
-- los siguientes NO lo pisan — el detalle por entrega vive en
-- initiative_deliveries. Ver upsertInitiative en lib/db/repos/initiatives.ts.
CREATE TABLE initiatives (
  schema_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  team_owner TEXT,
  bu TEXT,
  track TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
