-- 064: marca de intento de dato curioso en el parte diario.
--
-- Si la API del dato falla, el primer run NO postea: deja la fila pending
-- con fun_fact_attempted = 1 y el próximo tick postea sin dato (máximo 2
-- runs y 1 solo mensaje por día).
ALTER TABLE daily_guardia_posts ADD COLUMN fun_fact_attempted INTEGER NOT NULL DEFAULT 0;
