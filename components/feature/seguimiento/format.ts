/**
 * Seguimiento — formateo de lectura (puro, importable desde server y client).
 *
 * Duraciones en segundos → "X min" / "X h Y min". Horas en ART (HH:MM).
 */

const argTimeFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: "America/Argentina/Buenos_Aires",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
})

/** Segundos → "X min" (< 1 h) o "X h Y min" (≥ 1 h). Null → "—". */
export function formatDuration(totalSeconds: number | null): string {
  if (totalSeconds === null || !Number.isFinite(totalSeconds)) return "—"
  const seconds = Math.max(0, Math.round(totalSeconds))
  if (seconds < 60) return `${seconds} s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`
}

/** ISO timestamp → "HH:MM" en ART (null-safe). */
export function formatArgTime(iso: string | null): string {
  if (!iso) return "—"
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? "—" : argTimeFormatter.format(date)
}

/** Fecha ART YYYY-MM-DD → "Martes, 12 de agosto de 2026" (patrón mis-tareas). */
export function formatLongDate(dateISO: string): string {
  const [y, m, d] = dateISO.split("-").map(Number)
  if (!y || !m || !d) return dateISO
  return new Date(y, m - 1, d).toLocaleDateString("es-AR", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  })
}

/**
 * Umbrales de flags de /seguimiento (decisión local, documentada):
 * - "Promedio alto": ≥ 5 min por tarea (una célula lenta se nota).
 * - "Bache largo": ≥ 1 h sin entregas en el día.
 */
export const PROMEDIO_ALTO_SECONDS = 300
export const BACHE_LARGO_SECONDS = 3600

export type SeguimientoFlag = "Sin entregas" | "Promedio alto" | "Bache largo"

/** Flags visibles de un miembro (orden: sin entregas → promedio → bache). */
export function memberFlags(stats: {
  tareas: number
  promedio: number | null
  baches: number
}): SeguimientoFlag[] {
  const flags: SeguimientoFlag[] = []
  if (stats.tareas === 0) return ["Sin entregas"]
  if (stats.promedio !== null && stats.promedio >= PROMEDIO_ALTO_SECONDS) flags.push("Promedio alto")
  if (stats.baches >= BACHE_LARGO_SECONDS) flags.push("Bache largo")
  return flags
}

/** Flag principal para la card compacta (el primero, o null si va bien). */
export function primaryFlag(stats: {
  tareas: number
  promedio: number | null
  baches: number
}): SeguimientoFlag | null {
  return memberFlags(stats)[0] ?? null
}

/**
 * Trunca un label con "…" si excede `max` caracteres (ejes de gráficos,
 * nombres y schema_ids en listas). Único helper — reemplaza los duplicados
 * locales shortName/shortSchema de la vista y la card.
 */
export function truncateLabel(value: string, max = 20): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

/**
 * Minutos desde la última actividad → "ahora mismo" / "hace X min" /
 * "hace X h Y min". Null = sin actividad registrada. Lo usan la tira
 * "Ahora en mi célula" y las vistas de seguimiento (una sola fuente).
 */
export function haceLabel(minutes: number | null): string {
  if (minutes === null) return "Sin entregas"
  if (minutes <= 0) return "ahora mismo"
  if (minutes < 60) return `hace ${minutes} min`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `hace ${hours} h` : `hace ${hours} h ${rest} min`
}

export type BacheDayGroup<T> = {
  /** YYYY-MM-DD (wall-clock local, misma convención que los baches). */
  date: string
  totalSeconds: number
  bacheCount: number
  baches: T[]
}

/**
 * Baches de una tarea agrupados por DÍA (persona → tarea → día → bache).
 * La entrada ya viene cronológica (fecha ASC, inicio ASC — el orden que
 * garantiza `aggregateBachesOverview`) y los grupos salen en ese mismo
 * orden; cada grupo lleva su subtotal para el subheader del día.
 */
export function groupBachesByDay<T extends { date: string; seconds: number }>(
  baches: T[],
): Array<BacheDayGroup<T>> {
  const byDate = new Map<string, T[]>()
  for (const bache of baches) {
    const list = byDate.get(bache.date)
    if (list) list.push(bache)
    else byDate.set(bache.date, [bache])
  }
  return [...byDate.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([date, list]) => ({
      date,
      totalSeconds: list.reduce((sum, bache) => sum + bache.seconds, 0),
      bacheCount: list.length,
      baches: list,
    }))
}
