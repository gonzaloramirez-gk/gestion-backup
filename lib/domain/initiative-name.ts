/**
 * Nombre visible de una iniciativa (catálogo `initiatives.name`).
 *
 * El sync solo usa `table_name` (p. ej. `iniciativas_1p_3if_1793276612181`)
 * al CREAR una iniciativa desconocida; una vez que existe, conserva el nombre
 * del catálogo (`supabase-sync.ts`, `resolvedName`). Por eso el nombre se
 * puede editar desde la UI sin que el próximo sync lo pise.
 */

export const INITIATIVE_NAME_MAX_LENGTH = 80

export type InitiativeNameResult =
  | { ok: true; name: string }
  | { ok: false; error: string }

/**
 * Normaliza el nombre tecleado: reemplaza caracteres de control por espacio,
 * colapsa espacios repetidos y recorta los extremos. Rechaza vacío y nombres
 * demasiado largos (el tope evita romper las pills y la tabla).
 */
export function normalizeInitiativeName(value: string): InitiativeNameResult {
  const name = String(value ?? "")
    .replace(/[\u0000-\u001F\u007F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  if (name.length === 0) return { ok: false, error: "El nombre no puede estar vacío." }
  if (name.length > INITIATIVE_NAME_MAX_LENGTH) {
    return { ok: false, error: `El nombre no puede superar ${INITIATIVE_NAME_MAX_LENGTH} caracteres.` }
  }
  return { ok: true, name }
}
