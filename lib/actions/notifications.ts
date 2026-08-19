"use server"

import { getCurrentUserId } from "@/lib/auth"
import { getUserById } from "@/lib/db/repos/users"
import { markAllRead, markRead } from "@/lib/services/notifications"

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
