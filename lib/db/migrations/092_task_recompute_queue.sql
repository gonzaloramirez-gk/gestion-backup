-- 092_task_recompute_queue.sql — cola de fechas "sucias" que esperan recompute.
--
-- POR QUÉ (incidente 2026-10-01): el push de la planilla M6 corría un
-- `recomputeTaskSheetDates` COMPLETO por cada job encolado, y el lock por
-- planilla (079) deja UN solo job `running` en toda la flota. El throughput
-- quedaba atado a la duración de UN recompute (~1 recompute cada 16 s
-- medidos: 1.800 jobs en 9 h), así que un único job lento congelaba la
-- planilla entera (80 jobs encolados, 0 procesados en la hora 17–18 ART) y
-- la UI reportaba "1 hora de inactividad" a gente que sí había trabajado.
--
-- El rediseño DESACOPLA insert de recompute: el push inserta (milisegundos,
-- el lock por planilla lo sigue protegiendo contra races) y solo ENCOLA las
-- fechas tocadas. Un drain del worker agrupa por tarea y corre UN recompute
-- con la unión de las fechas pendientes: ~1.800 recomputes/día pasan a ~10–20.
--
-- Por qué en la BD y no en memoria del worker: la cola tiene que sobrevivir un
-- reinicio del proceso. Si las fechas vivieran en un Set, un reinicio entre el
-- insert y el drain perdería los stats de esas filas para siempre — el mismo
-- falso negativo que estamos arreglando, sólo que por otra causa.
--
-- La clave primaria (task_id, date) hace el enqueue IDEMPOTENTE: 20 pushes que
-- tocan la misma fecha dejan UNA fila pendiente, no 20 recomputes. Es lo que
-- permite que el drain sea "borra lo que successfully recomputaste" y no
-- "cuenta lo que había al empezar": una fecha reencolada durante el recompute
-- (nuevo push concurrente) queda para el siguiente tick en vez de perderse.
--
-- `requested_at` se refresca en cada enqueue: es la señal de antigüedad para
-- /health (el pending más viejo) — una fecha que se reencola sigue pendiente,
-- pero acaba de llegar, y el log de latencia debe reflejar eso.
--
-- Aditiva: tabla nueva, nadie la lee hasta el drain. IF NOT EXISTS por
-- consistencia con el resto del repo; el runner la saltea si ya está aplicada.
-- Sin FK a tasks: el modelo es append-only y sin cascadas en el resto del repo
-- (task_sheet_rows tampoco tiene FK), y una tarea borrada no debe borrar la
-- evidencia de qué fechas quedaron sin recomputar.
CREATE TABLE IF NOT EXISTS task_recompute_queue (
  task_id      TEXT NOT NULL,
  date         TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  PRIMARY KEY (task_id, date)
);
