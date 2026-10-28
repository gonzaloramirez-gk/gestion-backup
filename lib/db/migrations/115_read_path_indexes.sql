-- 115: índices que faltaban en el read path (auditoría Turso 2026-10-27).
--
-- Tres queries concentraban ~730K filas leídas por día SIN necesidad. Las tres
-- son aditivas (IF NOT EXISTS) y no cambian ninguna query: el planner las toma
-- solo. Costo de escritura despreciable (initiative_deliveries recibe ~2K
-- filas/día por iniciativa; las otras dos tablas son chicas).
--
-- 1) preloadRpcMatches (lib/db/repos/rpc-links.ts) hace
--      SELECT rpc_username, MAX(rpc_full_name)
--      FROM initiative_deliveries
--      WHERE rpc_username IN (...) AND rpc_full_name IS NOT NULL
--      GROUP BY rpc_username
--    El índice existente (rpc_username, art_date) NO cubre rpc_full_name, así
--    que SQLite escaneaba la tabla entera: 368K filas / 3,56 s para devolver
--    ~50 pares. Con el índice nuevo es index-only (50 seeks).
--
-- 2) employee_login_days se consulta por login_log_id (4 sitios en
--    lib/db/repos/employee-late-warnings.ts) y sólo tenía índice por
--    (person_id, week_start, state): cada lookup leía la tabla entera
--    (1,17K filas × 306 consultas/día).
--
-- 3) captcha_tasks se lee por art_date ordenando por completed_at; el índice
--    de art_date no cubre el ORDER BY, así que cada consulta ordenaba el
--    rango (745 consultas/día entre el día suelto y el rango).
--
-- Pendiente opcional (NO se hace acá para no tocar nada en un deploy de
-- viernes a la noche): idx_captcha_tasks_art_date queda redundante como
-- prefijo de idx_captcha_tasks_date_completed y se podría dropear.

CREATE INDEX IF NOT EXISTS idx_initiative_deliveries_user_name
  ON initiative_deliveries (rpc_username, rpc_full_name);

CREATE INDEX IF NOT EXISTS employee_login_days_login
  ON employee_login_days (login_log_id);

CREATE INDEX IF NOT EXISTS idx_captcha_tasks_date_completed
  ON captcha_tasks (art_date, completed_at);
