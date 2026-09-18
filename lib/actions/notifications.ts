"use server"

import { getCurrentUserId } from "@/lib/auth"
import { getUserById } from "@/lib/db/repos/users-switch"
import { getNotificationPrefs, setNotificationPrefs, type PrefsMap } from "@/lib/db/repos/notification-prefs-switch"
import { listAllNotifications, markAllRead, markRead } from "@/lib/services/notifications"
import { NOTIFICATION_TYPES, type NotificationType } from "@/lib/db/schema"
import type { Notification } from "@/lib/domain"

/**
 * Marca una notif como leída. Ownership server-side: solo se marcan las
 * propias (user_id = ? OR role = ?) — marcar una notif ajena es un no-op.
 */
export async function markNotificationReadAction(
  id: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const user = await getUserById(userId)
  if (!user || (user.role !== "supervisor" && user.role !== "pm")) {
    return { ok: false, error: "Acción no permitida." }
  }
  await markRead(id, userId, user.role)
  return { ok: true }
}

/** Marca todas las no leídas del usuario actual (badge → 0). */
export async function markAllNotificationsReadAction(): Promise<{ ok: true } | { ok: false; error: string }> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const user = await getUserById(userId)
  if (!user || (user.role !== "supervisor" && user.role !== "pm")) {
    return { ok: false, error: "Acción no permitida." }
  }
  await markAllRead(userId, user.role)
  return { ok: true }
}

/**
 * Históricas del usuario actual (leídas + no leídas), ordenadas por fecha
 * desc. Reforzado por célula: un supervisor solo ve las notificaciones de
 * los usuarios de sus células (las role-based se filtran por metadata.celula).
 */
export async function getNotificationHistoryAction(): Promise<
  { ok: true; data: Notification[] } | { ok: false; error: string }
> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const user = await getUserById(userId)
  if (!user || (user.role !== "supervisor" && user.role !== "pm")) {
    return { ok: false, error: "Acción no permitida." }
  }
  const notifications = await listAllNotifications(userId, user.role, user.celula ?? null)
  return { ok: true, data: notifications }
}

/**
 * Preferencias de notificación del usuario actual. Devuelve el mapa
 * célula → tipo → bool, más la lista de tipos y células disponibles.
 */
export async function getNotificationPrefsAction(): Promise<
  | { ok: true; data: { prefs: PrefsMap; types: NotificationType[] } }
  | { ok: false; error: string }
> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const prefs = await getNotificationPrefs(userId)
  return { ok: true, data: { prefs, types: [...NOTIFICATION_TYPES] } }
}

/**
 * Actualiza las prefs de UNA clave de célula (o '*') del usuario actual.
 * `enabled` por tipo: solo se guardan los que difieren del default ON.
 */
export async function updateNotificationPrefsAction(
  scope: string,
  toggles: Record<string, boolean>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }

  const current = await getNotificationPrefs(userId)
  // Solo guardar los tipos explícitamente apagados (default ON) para no
  // inflar el JSON con trues.
  const off: Record<string, boolean> = {}
  for (const [type, enabled] of Object.entries(toggles)) {
    if (NOTIFICATION_TYPES.includes(type as NotificationType) && !enabled) off[type] = false
  }
  const next: PrefsMap = { ...current, [scope]: off }
  await setNotificationPrefs(userId, next)
  return { ok: true }
}
