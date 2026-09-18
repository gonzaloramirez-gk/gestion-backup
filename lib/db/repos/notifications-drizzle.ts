/**
 * Notifications repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/notifications.ts: idempotent INSERT via
 * the unique_key UNIQUE, reads/marking scoped to the recipient (user OR
 * role). The libsql functions stay the live path — nothing here is called by
 * production code yet (see lib/db/driver.ts).
 */
import { randomUUID } from "node:crypto";

import { and, desc, eq, isNull, or } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { notifications } from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import type { Notification, UserRole } from "@/lib/domain";
import type { NotificationInsert } from "./notifications";

function toNotification(row: typeof notifications.$inferSelect): Notification {
  let metadata: Record<string, unknown> = {};
  try {
    metadata = JSON.parse(row.metadata) as Record<string, unknown>;
  } catch {
    // Malformed metadata must not break the badge/panel read.
  }
  return normalizeRowTimestamps({
    id: row.id,
    recipientUserId: row.recipientUserId,
    recipientRole: row.recipientRole as Notification["recipientRole"],
    type: row.type as Notification["type"],
    severity: row.severity as Notification["severity"],
    metadata,
    uniqueKey: row.uniqueKey,
    readAt: row.readAt,
    createdAt: row.createdAt,
  });
}

/** INSERT ... ON CONFLICT(unique_key) DO NOTHING — 1 when inserted, 0 when known. */
export async function insertIdempotentDrizzle(input: NotificationInsert): Promise<number> {
  const db = getDrizzleDb();
  // The real rowcount decides the return value (never an unconditional 1):
  // a conflicting unique_key inserts nothing and must report 0.
  const inserted = await db
    .insert(notifications)
    .values({
      id: randomUUID(),
      recipientUserId: input.recipientUserId,
      recipientRole: input.recipientRole,
      type: input.type,
      severity: input.severity,
      metadata: JSON.stringify(input.metadata ?? {}),
      uniqueKey: input.uniqueKey,
      readAt: null,
      createdAt: new Date().toISOString(),
    })
    .onConflictDoNothing({ target: notifications.uniqueKey })
    .returning({ id: notifications.id });
  return inserted.length > 0 ? 1 : 0;
}

/** Unread notifications of the recipient (user or role), newest first. */
export async function listUnreadDrizzle(userId: string, role: UserRole): Promise<Notification[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(notifications)
    .where(
      and(
        isNull(notifications.readAt),
        or(eq(notifications.recipientUserId, userId), eq(notifications.recipientRole, role)),
      ),
    )
    .orderBy(desc(notifications.createdAt));
  return rows.map(toNotification);
}

/** ALL of the recipient's (read + unread), newest first, with a safe limit. */
export async function listAllDrizzle(
  userId: string,
  role: UserRole,
  limit = 500,
): Promise<Notification[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(notifications)
    .where(or(eq(notifications.recipientUserId, userId), eq(notifications.recipientRole, role)))
    .orderBy(desc(notifications.createdAt))
    .limit(limit);
  return rows.map(toNotification);
}

/** Marks ONE notification read, only when owned and still unread. */
export async function markReadDrizzle(id: string, userId: string, role: UserRole): Promise<boolean> {
  const db = getDrizzleDb();
  const owned = await db
    .select({ id: notifications.id })
    .from(notifications)
    .where(
      and(
        eq(notifications.id, id),
        isNull(notifications.readAt),
        or(eq(notifications.recipientUserId, userId), eq(notifications.recipientRole, role)),
      ),
    );
  if (owned.length === 0) return false;
  await db
    .update(notifications)
    .set({ readAt: new Date().toISOString() })
    .where(
      and(
        eq(notifications.id, id),
        isNull(notifications.readAt),
        or(eq(notifications.recipientUserId, userId), eq(notifications.recipientRole, role)),
      ),
    );
  return true;
}

/** Marks every owned unread notification read. Returns how many changed. */
export async function markAllReadDrizzle(userId: string, role: UserRole): Promise<number> {
  const db = getDrizzleDb();
  const unread = await db
    .select({ id: notifications.id })
    .from(notifications)
    .where(
      and(
        isNull(notifications.readAt),
        or(eq(notifications.recipientUserId, userId), eq(notifications.recipientRole, role)),
      ),
    );
  if (unread.length === 0) return 0;
  await db
    .update(notifications)
    .set({ readAt: new Date().toISOString() })
    .where(
      and(
        isNull(notifications.readAt),
        or(eq(notifications.recipientUserId, userId), eq(notifications.recipientRole, role)),
      ),
    );
  return unread.length;
}

export async function getByIdDrizzle(id: string): Promise<Notification | undefined> {
  const db = getDrizzleDb();
  const rows = await db.select().from(notifications).where(eq(notifications.id, id));
  return rows[0] ? toNotification(rows[0]) : undefined;
}
