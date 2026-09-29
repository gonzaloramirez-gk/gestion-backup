/**
 * Claves de pintado azul barra ↔ justificación (spec V1 2026-09-10).
 *
 * Vive en dominio (sin node:fs ni BD) para que el server (core) y el
 * cliente (`task-sheet-detail`) compartan LA MISMA normalización sin
 * arrastrar nada al bundle: `gap.from/gap.to` en la vista llegan ISO
 * ("YYYY-MM-DD HH:MM:SS") mientras la justificación guarda "HH:MM" —
 * matchear sin normalizar es un bug silencioso (nunca pinta azul).
 */

export type JustifiedGapRef = {
  /** Jornada del bache (YYYY-MM-DD). */
  date: string
  /** Inicio de la ventana (HH:MM ya normalizado por el server). */
  from: string
  /** Fin de la ventana (HH:MM ya normalizado por el server). */
  to: string
  /**
   * Minutos justificados de ESTA fila (spec baches-partial-justify
   * 2026-09-21): una ventana puede apilar varios parciales; los lectores
   * SUMAN por clave en vez de tratar cualquier fila como cobertura total.
   */
  minutes: number
}

/**
 * "2026-09-08 10:14:00" (o con "T") → "10:14"; "10:14:00" → "10:14";
 * "10:14" → tal cual. Fallback: trim (nunca rompe el match por formato).
 */
export function normalizeGapHM(value: string): string {
  const trimmed = value.trim()
  const iso = trimmed.match(/^\d{4}-\d{2}-\d{2}[T ](\d{2}):(\d{2})/)
  if (iso) return `${iso[1]}:${iso[2]}`
  const hm = trimmed.match(/^(\d{2}):(\d{2})/)
  if (hm) return `${hm[1]}:${hm[2]}`
  return trimmed
}

/** Clave de sincronía pintado: `fecha|desde|hasta` (HH:MM normalizados). */
export function justifiedGapViewKey(date: string, from: string, to: string): string {
  return `${date}|${normalizeGapHM(from)}|${normalizeGapHM(to)}`
}

/** Índice de ventanas justificadas — un solo pase, sin N+1. */
export function buildJustifiedGapKeys(rows: JustifiedGapRef[]): Set<string> {
  const keys = new Set<string>()
  for (const row of rows) keys.add(justifiedGapViewKey(row.date, row.from, row.to))
  return keys
}

/**
 * Suma de minutos justificados por ventana (spec baches-partial-justify
 * 2026-09-21): una clave puede apilar varios parciales — el total es la
 * SUMA, no la presencia. Puro, sin BD.
 */
export function buildJustifiedMinutesMap(rows: JustifiedGapRef[]): Map<string, number> {
  const sums = new Map<string, number>()
  for (const row of rows) {
    const key = justifiedGapViewKey(row.date, row.from, row.to)
    sums.set(key, (sums.get(key) ?? 0) + Math.max(0, Math.round(row.minutes)))
  }
  return sums
}

/**
 * Estado de pintado por ratio justificada/neta (spec baches-partial-justify
 * 2026-09-21): `none` sin cobertura, `partial` con resto pendiente, `full`
 * al llegar al neto. Puro, sin BD.
 */
export function gapPaintState(justifiedMinutes: number, netMinutes: number): "none" | "partial" | "full" {
  if (!Number.isFinite(netMinutes) || netMinutes <= 0) return "none"
  const capped = Math.min(Math.max(0, justifiedMinutes), netMinutes)
  if (capped <= 0) return "none"
  if (capped >= netMinutes) return "full"
  return "partial"
}

/**
 * Ancho azul del split (spec baches-partial-justify 2026-09-21): % de la
 * barra que pinta justificado (0–100, redondeado). `none` → 0, `full` →
 * 100, `partial` → ratio. Puro, sin BD — la timeline y los tests comparten
 * esta única fórmula (el azul sigue siendo "justificado", sin tercer color).
 */
export function gapSplitPct(justifiedMinutes: number, netMinutes: number): number {
  if (gapPaintState(justifiedMinutes, netMinutes) === "none") return 0
  if (!Number.isFinite(netMinutes) || netMinutes <= 0) return 0
  return Math.min(100, Math.round((Math.min(justifiedMinutes, netMinutes) / netMinutes) * 100))
}

/** ¿Este gap (card o segmento de barra) tiene justificación activa? */
export function isGapJustified(
  keys: ReadonlySet<string>,
  date: string,
  from: string,
  to: string,
): boolean {
  return keys.has(justifiedGapViewKey(date, from, to))
}
