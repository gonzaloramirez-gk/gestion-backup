/**
 * Vista rápida de iniciativas por usuario (/seguimiento y
 * /pm/seguimiento) — qué pills ve cada usuario en la fila de favoritos.
 *
 * Guarda la lista ordenada de valores del filtro ?schema= (schema_id de
 * plataforma o id de tarea de planilla pura) como JSON en UNA fila por
 * usuario (mismo patrón minimalista que notification_prefs: 1 read + 1
 * write, sin queries relacionales — respeta el presupuesto de writes de
 * Turso). Es preferencia de VISIBILIDAD, no de filtrado: la selección sigue
 * siendo single-select (?schema= con un solo valor). Claves que ya no
 * existen se descartan al resolver (nunca en el repo: acá solo se persiste
 * lo que la UI guardó). El cliente nunca guarda el vacío (quitar la última
 * muestra todo sin persistir), así que [] = nunca configuró.
 */
import { mutate, queryOne } from "../query"

/** Límite defensivo: la vista rápida cabe en una fila de pills, nunca es una lista larga. */
export const MAX_SEGUIMIENTO_PREFS = 50

function sanitizeSchemas(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== "string") continue
    const value = item.trim()
    if (!value || seen.has(value)) continue
    seen.add(value)
    out.push(value)
    if (out.length >= MAX_SEGUIMIENTO_PREFS) break
  }
  return out
}

/** Lee la vista rápida guardada del usuario ([] si nunca configuró o el JSON está roto). */
export async function getSeguimientoPrefs(userId: string): Promise<string[]> {
  const row = await queryOne<{ schemas_json: string }>(
    "SELECT schemas_json FROM seguimiento_prefs WHERE user_id = ?",
    [userId],
  )
  if (!row) return []
  try {
    return sanitizeSchemas(JSON.parse(row.schemas_json))
  } catch {
    return []
  }
}

/** Reemplaza la vista rápida guardada del usuario (upsert de una sola fila). */
export async function setSeguimientoPrefs(userId: string, schemas: string[]): Promise<void> {
  const clean = sanitizeSchemas(schemas)
  const now = new Date().toISOString()
  await mutate(
    `INSERT INTO seguimiento_prefs (user_id, schemas_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET schemas_json = excluded.schemas_json, updated_at = excluded.updated_at`,
    [userId, JSON.stringify(clean), now],
  )
}
