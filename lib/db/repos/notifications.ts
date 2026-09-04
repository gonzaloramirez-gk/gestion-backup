/**
 * Notifications repository — capa de datos de notificaciones in-app.
 *
 * INSERT idempotente vía `unique_key` UNIQUE: un re-intento de la misma
 * señal + audiencia no inserta ni lanza. Las consultas de lectura/marcado
 * son por destinatario: `recipient_user_id = ?` OR `recipient_role = ?`
 * ("solo propias" — incluye las recibidas por rol).
 */
import { randomUUID } from "node:crypto"

import { mutate, query, queryOne } from "../query"
import type { NotificationRow } from "../schema"
import type { Notification, NotificationSeverity, NotificationType, UserRole } from "@/lib/domain"

export type NotificationInsert = {
  recipientUserId: string | null
  recipientRole: UserRole | null
  type: NotificationType
  severity: NotificationSeverity
  metadata: Record<string, unknown>
  uniqueKey: string
}

function toNotification(row: NotificationRow): Notification {
  let metadata: Record<string, unknown> = {}
  try {
    metadata = JSON.parse(row.metadata) as Record<string, unknown>
  } catch {
    // metadata malformado no debe romper la lectura del badge/panel.
  }
  return {
    id: row.id,
    recipientUserId: row.recipient_user_id,
    recipientRole: row.recipient_role,
    type: row.type,
    severity: row.severity,
    metadata,
    uniqueKey: row.unique_key,
    readAt: row.read_at,
    createdAt: row.created_at,
  }
}

/** INSERT ... ON CONFLICT(unique_key) DO NOTHING — idempotente por señal. Devuelve 1 si insertó, 0 si ya existía. */
export async function insertIdempotent(input: NotificationInsert): Promise<number> {
  const changes = await mutate(
    `INSERT INTO notifications
       (id, recipient_user_id, recipient_role, type, severity, metadata, unique_key, read_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
     ON CONFLICT (unique_key) DO NOTHING`,
    [
      randomUUID(),
      input.recipientUserId,
      input.recipientRole,
      input.type,
      input.severity,
      JSON.stringify(input.metadata ?? {}),
      input.uniqueKey,
      new Date().toISOString(),
    ],
  )
  return changes
}

/** No leídas del destinatario (usuario o rol), nuevas primero. */
export async function listUnread(userId: string, role: UserRole): Promise<Notification[]> {
  const rows = await query<NotificationRow>(
    `SELECT * FROM notifications
     WHERE read_at IS NULL AND (recipient_user_id = ? OR recipient_role = ?)
     ORDER BY created_at DESC`,
    [userId, role],
  )
  return rows.map(toNotification)
}

/**
 * TODAS las del destinatario (leídas + no leídas), nuevas primero, con un
 * límite de seguridad para la vista histórica. Es la fuente del "ver
 * históricas" del bell.
 */
export async function listAll(userId: string, role: UserRole, limit = 500): Promise<Notification[]> {
  const rows = await query<NotificationRow>(
    `SELECT * FROM notifications
     WHERE (recipient_user_id = ? OR recipient_role = ?)
     ORDER BY created_at DESC
     LIMIT ?`,
    [userId, role, limit],
  )
  return rows.map(toNotification)
}

/**
 * Marca leída UNA notif, solo si es propia (user_id = ? OR role = ?) y aún
 * no estaba leída. Devuelve true cuando efectivamente la cambió — marcar una
 * notif ajena es un no-op (ownership).
 */
export async function markRead(id: string, userId: string, role: UserRole): Promise<boolean> {
  const changes = await mutate(
    `UPDATE notifications SET read_at = ?
     WHERE id = ? AND read_at IS NULL AND (recipient_user_id = ? OR recipient_role = ?)`,
    [new Date().toISOString(), id, userId, role],
  )
  return changes > 0
}

/** Marca todas las no leídas propias (usuario o rol). Devuelve cuántas cambió. */
export async function markAllRead(userId: string, role: UserRole): Promise<number> {
  const changes = await mutate(
    `UPDATE notifications SET read_at = ?
     WHERE read_at IS NULL AND (recipient_user_id = ? OR recipient_role = ?)`,
    [new Date().toISOString(), userId, role],
  )
  return changes
}

export async function getById(id: string): Promise<Notification | undefined> {
  const row = await queryOne<NotificationRow>("SELECT * FROM notifications WHERE id = ?", [id])
  return row ? toNotification(row) : undefined
}
