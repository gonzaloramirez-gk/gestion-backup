-- 125: ranking global de partidas de Team Runner.
--
-- Una fila por partida terminada. El juego corre en el navegador; solo el
-- resultado final viaja a la DB para el top global. `run_key` es idempotente
-- (evita duplicados por reintentos/StrictMode).
CREATE TABLE IF NOT EXISTS team_runner_runs (
  id TEXT PRIMARY KEY,
  player_key TEXT NOT NULL,
  player_name TEXT NOT NULL,
  score INTEGER NOT NULL,
  run_key TEXT NOT NULL,
  played_date TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_team_runner_runs_run_key
  ON team_runner_runs (run_key);
CREATE INDEX IF NOT EXISTS idx_team_runner_runs_score
  ON team_runner_runs (score DESC);
CREATE INDEX IF NOT EXISTS idx_team_runner_runs_player
  ON team_runner_runs (player_key, score DESC);
