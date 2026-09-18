import { NextResponse } from "next/server"

import { requireAuth } from "@/lib/auth-guard"
import { getUserById } from "@/lib/db/repos/users-switch"
import { listUnread } from "@/lib/services/notifications"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * GET /api/notifications — listado de no leídas + conteo para el badge.
 *
 * Solo sesiones de usuario (supervisor o PM): una persona sin cuenta user
 * nunca ve ni recibe notificaciones. La query es por destinatario
 * (user_id = ? OR role = ?) — el rol se resuelve del lado del server, nunca
 * del cliente. Respuesta: { notifications: Notification[], unreadCount }.
 */
export async function GET(): Promise<Response> {
  const userId = await requireAuth()
  const user = await getUserById(userId)
  if (!user || (user.role !== "supervisor" && user.role !== "pm")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  }
  const notifications = await listUnread(userId, user.role)
  return NextResponse.json({ notifications, unreadCount: notifications.length })
}
