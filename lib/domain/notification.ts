/**
 * Pure domain types — notificaciones in-app (auto-notifications, Fase 1).
 *
 * Una fila por destinatario: usuario (`recipientUserId`) o rol
 * (`recipientRole`, exactamente uno). `metadata` es el payload por tipo de
 * señal (display name, hora, IP, gaps…). `uniqueKey` garantiza idempotencia:
 * la misma señal + audiencia nunca re-notifica.
 */
import type { NotificationSeverity, NotificationType, UserRole } from "@/lib/db/schema"

export type { NotificationSeverity, NotificationType }

export type Notification = {
  id: string
  recipientUserId: string | null
  recipientRole: UserRole | null
  type: NotificationType
  severity: NotificationSeverity
  /** Payload por tipo de señal (ver lib/services/notifications). */
  metadata: Record<string, unknown>
  uniqueKey: string
  /** null = no leída (badge). */
  readAt: string | null
  createdAt: string
}

/**
 * Ids de `current` ausentes en `prevSeen`, preservando el orden de `current`.
 *
 * Helper puro (cero deps) para el diff de notificaciones del bell. El baseline
 * del primer poll es responsabilidad del caller (siembra `seenIds` y no
 * dispara); acá no hay estado: dado lo ya visto y lo actual, qué es nuevo.
 */
export function newNotificationIds(prevSeen: readonly string[], current: readonly string[]): string[] {
  const seen = new Set(prevSeen)
  return current.filter((id) => !seen.has(id))
}
