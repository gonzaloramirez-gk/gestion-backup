"use server"

import { getCurrentUserId } from "@/lib/auth"
import { getUserById, updateCelula, updateSlackEmail } from "@/lib/db/repos/users-switch"

const MAX_CELULA_LENGTH = 40
const MAX_SLACK_EMAIL_LENGTH = 120
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * Sets the cell name of the current supervisor (empty string clears it).
 * Supervisor-only: the PM has no cell of their own.
 */
export async function updateCelulaAction(
  celula: string,
): Promise<{ ok: true; celula: string | null } | { ok: false; error: string }> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const user = await getUserById(userId)
  if (!user || user.role !== "supervisor") {
    return { ok: false, error: "Solo los supervisores pueden definir una célula." }
  }
  const trimmed = celula.trim()
  if (trimmed.length > MAX_CELULA_LENGTH) {
    return { ok: false, error: `El nombre de la célula no puede superar los ${MAX_CELULA_LENGTH} caracteres.` }
  }
  const value = trimmed || null
  await updateCelula(userId, value)
  return { ok: true, celula: value }
}

/**
 * Email corporativo del supervisor para los DM de Slack (baches > 25 min de
 * su célula). No hace falta que sea único entre supervisores: instancias de
 * test pueden compartir cuenta de Slack — el env dedupea por Slack user id.
 * Supervisor-only (el PM no recibe baches). Vacío limpia el campo.
 */
export async function updateSlackEmailAction(
  email: string,
): Promise<{ ok: true; email: string | null } | { ok: false; error: string }> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const user = await getUserById(userId)
  if (!user || user.role !== "supervisor") {
    return { ok: false, error: "Solo los supervisores pueden definir el email de Slack." }
  }
  const trimmed = email.trim()
  if (trimmed.length > MAX_SLACK_EMAIL_LENGTH) {
    return { ok: false, error: `El email no puede superar los ${MAX_SLACK_EMAIL_LENGTH} caracteres.` }
  }
  if (trimmed !== "" && !EMAIL_PATTERN.test(trimmed)) {
    return { ok: false, error: "El email no tiene un formato válido." }
  }
  const value = trimmed || null
  await updateSlackEmail(userId, value)
  return { ok: true, email: value }
}
