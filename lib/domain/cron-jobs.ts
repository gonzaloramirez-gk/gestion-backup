/**
 * Qué jobs corre el tick del cron y cuáles no.
 *
 * POR QUÉ VIVE ACÁ Y NO EN EL ROUTE
 * El 2026-11-05 `ingest` se agregó a las exclusiones del tick y rompió
 * producción: el push de Apps Script inserta filas y ENCOLA fechas
 * (`enqueueRecomputeDates`), pero el drenaje de esa cola vive en el job
 * `ingest` (`drainRecomputeQueue`). Sin él, `task_recompute_queue` crecía sin
 * límite y `task_daily_stats` quedaba vacía → `/seguimiento` no mostraba
 * ningún día.
 *
 * Al sacar estos conjuntos del route (que Next no permite exportar) se pueden
 * testear sin levantar el grafo de servicios: `tests/cron-tick-exclusions.test.ts`
 * falla si alguien vuelve a excluir `ingest`.
 */

/** Jobs que corren en el VPS, no en el tick de Vercel. */
export const VPS_ONLY_JOBS = new Set(["manual-loads"])

/** Jobs con endpoint propio. */
export const HANDLED_ELSEWHERE_JOBS = new Set(["supabase"])

/**
 * Jobs excluidos del tick.
 *
 * `ingest` NO va acá: su intake es un no-op (el push va directo a
 * `/api/ingest/sheets`), pero el drenaje de recompute vive adentro. Excluirlo
 * deja las stats diarias sin calcular.
 */
export const TICK_EXCLUDED_JOBS = new Set(["sync"])
