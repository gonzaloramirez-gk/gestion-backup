-- 025_seed_runs.sql — Registro de seeds de aplicación ya aplicados.
--
-- El seed de usuarios de producción (lib/db/prod-seed.ts) fuerza la
-- contraseña inicial solo en su primera corrida. Esta tabla lo hace
-- idempotente: una vez registrado el seed, las corridas siguientes solo
-- crean usuarios faltantes y jamás vuelven a tocar contraseñas existentes.

CREATE TABLE IF NOT EXISTS seed_runs (
  name TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
);
