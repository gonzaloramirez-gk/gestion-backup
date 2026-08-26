/**
 * Regla de cambio de ubicación (M2) — dominio puro, sin DB ni servicios.
 *
 * Extraída del detector `detectLocationChange` (lib/services/notifications)
 * para que el dashboard /pm evalúe la MISMA regla como lectura, sin acoplar
 * la lectura a la detección por evento (design D1 — cero drift):
 * la ubicación actual es "nueva" si no está entre las 4 previas non-null
 * (ventana de 8 logins) y existe al menos 1 previa.
 */

/** Ventana de historial del detector: últimos 8 logins por persona. */
export const LOCATION_HISTORY_WINDOW = 8

/** Cantidad de ubicaciones previas non-null a comparar. */
export const LOCATION_PREVIOUS_COUNT = 4

/**
 * Ubicaciones previas non-null de una historia en orden desc (más reciente
 * primero), recortadas a LOCATION_PREVIOUS_COUNT. Los null (logins sin
 * geolocalización) no cuentan como previas.
 */
export function previousLocations(history: Array<string | null>): string[] {
  return history
    .filter((x): x is string => Boolean(x))
    .slice(0, LOCATION_PREVIOUS_COUNT)
}

/**
 * ¿La ubicación actual NO está entre las previas? Requiere al menos 1
 * previa: un primer login sin historial no es un cambio.
 */
export function isLocationChange(previous: string[], current: string): boolean {
  if (previous.length === 0) return false
  return !previous.includes(current)
}