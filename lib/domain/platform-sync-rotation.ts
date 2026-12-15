/**
 * Orden circular del sync de plataforma (`/api/sync/platform`).
 *
 * POR QUÉ EXISTE (2026-12-15)
 * El endpoint recorre las iniciativas activas en orden de catálogo y corta
 * por presupuesto de tiempo (`SYNC_MAX_MS`, default 240s). Sin rotación, si
 * el corte cae siempre en el mismo lugar (o si hay un tope fijo, como el de
 * 30 vigente hasta hoy), las últimas del catálogo quedan afuera en TODAS las
 * corridas. El cursor guardado en `sync_state` apunta a la primera pendiente
 * de la corrida anterior: la próxima arranca ahí y da la vuelta.
 */
export function rotateFromCursor(ids: readonly string[], cursor: string | null): string[] {
  if (!cursor) return [...ids]
  const index = ids.indexOf(cursor)
  if (index <= 0) return [...ids]
  return [...ids.slice(index), ...ids.slice(0, index)]
}

/** Próximo cursor tras procesar `processedCount` ids; null = corrida completa. */
export function nextCursorAfterRun(orderedIds: readonly string[], processedCount: number): string | null {
  if (processedCount >= orderedIds.length) return null
  const next = orderedIds[Math.max(0, processedCount)]
  return next ?? null
}
