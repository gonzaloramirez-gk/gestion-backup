/**
 * Notification preferences repository — qué tipos de notificación recibe cada
 * usuario, por célula.
 *
 * Estructura de `prefs_json`: `{ "<célula>": { "<notificationType>": boolean } }`.
 * - Supervisor: usa la clave `*` (sus notificaciones ya van scoped a su célula
 *   por cellSupervisorTargets).
 * - PM: una clave por célula (la PM elige qué recibe de cada una) + `*` para
 *   las org-wide (unmatched).
 * - Valor ausente = activado por defecto (default ON): las prefs solo apagan
 *   lo que el usuario desactiva explícitamente.
 */
import { mutate, queryOne } from "../query"

export type PrefsMap = Record<string, Record<string, boolean>>

const DEFAULT_PREFS: PrefsMap = {}

/** Lee las prefs de un usuario (JSON → objeto); {} si no tiene fila. */
export async function getNotificationPrefs(userId: string): Promise<PrefsMap> {
  const row = await queryOne<{ prefs_json: string }>(
    "SELECT prefs_json FROM notification_prefs WHERE user_id = ?",
    [userId],
  )
  if (!row) return { ...DEFAULT_PREFS }
  try {
    const parsed = JSON.parse(row.prefs_json) as Record<string, unknown>
    return (parsed && typeof parsed === "object" ? parsed : {}) as PrefsMap
  } catch {
    return { ...DEFAULT_PREFS }
  }
}

/** Guarda las prefs completas de un usuario (reemplaza). */
export async function setNotificationPrefs(userId: string, prefs: PrefsMap): Promise<void> {
  const now = new Date().toISOString()
  await mutate(
    `INSERT INTO notification_prefs (user_id, prefs_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET prefs_json = excluded.prefs_json, updated_at = excluded.updated_at`,
    [userId, JSON.stringify(prefs), now],
  )
}

/**
 * ¿El tipo está ACTIVADO para el usuario en la célula dada?
 * Default ON: ausente = true. `type` siempre en la lista NOTIFICATION_TYPES.
 */
export function isTypeEnabled(
  prefs: PrefsMap,
  celula: string | null,
  type: string,
): boolean {
  const scope = celula ?? "*"
  // Primero la clave específica de célula; si no está, la general '*'.
  const scopePrefs = prefs[scope] ?? prefs["*"] ?? {}
  return scopePrefs[type] !== false
}
