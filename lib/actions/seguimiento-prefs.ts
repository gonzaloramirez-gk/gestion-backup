"use server"

/**
 * Actions de vista rápida de iniciativas (/seguimiento y
 * /pm/seguimiento) — persistencia per-user de los favoritos visibles.
 *
 * - get: la page (server) la lee directo del repo en el primer paint; esta
 *   action existe para re-hidratar desde el cliente si hiciera falta.
 * - save: el cliente la llama con debounce SOLO cuando el usuario agrega o
 *   quita favoritos del popover (nunca en el load: un deep-link ?schema= no
 *   pisa prefs ajenas; nunca con el conjunto vacío: quitar la última muestra
 *   todo sin persistir).
 *   Write-only-on-change: el cliente compara antes de llamar, acá se
 *   sanea y se hace un único upsert (presupuesto de writes de Turso).
 *
 * Solo supervisor y PM (los únicos que ven /seguimiento y /pm/seguimiento).
 * La auth canónica es getCurrentUserId (lib/auth.ts) — sin segunda fuente.
 */
import { getCurrentUserId } from "@/lib/auth"
import { getUserById } from "@/lib/db/repos/users-switch"
import {
  getSeguimientoPrefs,
  setSeguimientoPrefs,
} from "@/lib/db/repos/seguimiento-prefs-switch"

async function requireSeguimientoReader(): Promise<string | null> {
  const userId = await getCurrentUserId()
  if (!userId) return null
  const user = await getUserById(userId)
  if (!user || (user.role !== "supervisor" && user.role !== "pm")) return null
  return userId
}

export async function getSeguimientoPrefsAction(): Promise<
  { ok: true; schemas: string[] } | { ok: false; error: string }
> {
  const userId = await requireSeguimientoReader()
  if (!userId) return { ok: false, error: "No autenticado." }
  const schemas = await getSeguimientoPrefs(userId)
  return { ok: true, schemas }
}

export async function saveSeguimientoPrefsAction(
  schemas: string[],
): Promise<{ ok: true } | { ok: false; error: string }> {
  const userId = await requireSeguimientoReader()
  if (!userId) return { ok: false, error: "No autenticado." }
  await setSeguimientoPrefs(userId, schemas)
  return { ok: true }
}
