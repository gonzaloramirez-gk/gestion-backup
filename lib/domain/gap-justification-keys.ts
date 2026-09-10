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

/** ¿Este gap (card o segmento de barra) tiene justificación activa? */
export function isGapJustified(
  keys: ReadonlySet<string>,
  date: string,
  from: string,
  to: string,
): boolean {
  return keys.has(justifiedGapViewKey(date, from, to))
}
