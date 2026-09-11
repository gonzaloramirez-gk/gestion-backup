-- 068: ciclo de vida semanal del tablero de guardias.
--
-- `weekend_key` (`sábado|domingo`, ISO) es el fin de semana al que pertenece el
-- payload vigente: un tablero de un fin de semana viejo no se muestra en el
-- nuevo. El primer read de /guardias resetea el payload al detectar el cambio.
--
-- `cleaned_weekend_key` es el marcador idempotente de la limpieza de fin de
-- semana ya ejecutada (borrado de TODOS los candidatos manuales + reset del
-- tablero): el mismo fin de semana nunca se limpia dos veces.
--
-- Aditiva: no toca `weekend_assignments` (fuente de "quién trabajó el finde
-- pasado" para los colores de sugerencia) ni `weekend_drafts`.
ALTER TABLE weekend_board_state ADD COLUMN weekend_key TEXT;
ALTER TABLE weekend_board_state ADD COLUMN cleaned_weekend_key TEXT;
