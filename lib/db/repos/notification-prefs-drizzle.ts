/**
 * Notification preferences repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/notification-prefs.ts: per-user prefs
 * JSON, upsert by user id. Pure helper isTypeEnabled is re-exported from the
 * original module (no drift). The libsql functions stay the live path —
 * nothing here is called by production code yet (see lib/db/driver.ts).
 */
import { eq } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { notificationPrefs } from "../drizzle-schema";
import type { PrefsMap } from "./notification-prefs";

export { isTypeEnabled, type PrefsMap } from "./notification-prefs";

const DEFAULT_PREFS: PrefsMap = {};

/** Reads a user's prefs (JSON to object); {} when the row is missing. */
export async function getNotificationPrefsDrizzle(userId: string): Promise<PrefsMap> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ prefsJson: notificationPrefs.prefsJson })
    .from(notificationPrefs)
    .where(eq(notificationPrefs.userId, userId));
  const row = rows[0];
  if (!row) return { ...DEFAULT_PREFS };
  try {
    const parsed = JSON.parse(row.prefsJson) as Record<string, unknown>;
    return (parsed && typeof parsed === "object" ? parsed : {}) as PrefsMap;
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

/** Saves a user's full prefs (replace). */
export async function setNotificationPrefsDrizzle(userId: string, prefs: PrefsMap): Promise<void> {
  const db = getDrizzleDb();
  const now = new Date().toISOString();
  await db
    .insert(notificationPrefs)
    .values({ userId, prefsJson: JSON.stringify(prefs), updatedAt: now })
    .onConflictDoUpdate({
      target: notificationPrefs.userId,
      set: { prefsJson: JSON.stringify(prefs), updatedAt: now },
    });
}
