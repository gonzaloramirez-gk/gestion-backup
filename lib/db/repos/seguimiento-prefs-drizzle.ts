/**
 * Seguimiento prefs repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/seguimiento-prefs.ts: the ordered list of
 * visible ?schema= pills, persisted as JSON in ONE row per user (same
 * minimal shape as notification_prefs: 1 read + 1 write, no relational
 * queries). The libsql functions stay the live path — see lib/db/driver.ts.
 */
import { eq } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { seguimientoPrefs } from "../drizzle-schema";
import { MAX_SEGUIMIENTO_PREFS } from "./seguimiento-prefs";

export { MAX_SEGUIMIENTO_PREFS } from "./seguimiento-prefs";

/**
 * Reads the user's saved quick view ([] when never configured or the JSON is
 * broken). Mirrors seguimiento-prefs.ts `getSeguimientoPrefs`.
 */
export async function getSeguimientoPrefsDrizzle(userId: string): Promise<string[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ schemasJson: seguimientoPrefs.schemasJson })
    .from(seguimientoPrefs)
    .where(eq(seguimientoPrefs.userId, userId));
  const row = rows[0];
  if (!row) return [];
  try {
    return sanitizeSchemas(JSON.parse(row.schemasJson));
  } catch {
    return [];
  }
}

/**
 * Replaces the user's saved quick view (single-row upsert). Mirrors
 * seguimiento-prefs.ts `setSeguimientoPrefs`.
 *
 * WRITE, no arbitration needed: the key is the user_id PRIMARY KEY and the
 * statement is one atomic `INSERT ... ON CONFLICT (user_id) DO UPDATE`, so two
 * concurrent saves of the SAME user are last-writer-wins on one row — the exact
 * outcome the libsql upsert has under SQLite. Nothing is read-modify-written and
 * no sequence is involved, so there is no window a lock would need to close.
 */
export async function setSeguimientoPrefsDrizzle(userId: string, schemas: string[]): Promise<void> {
  const db = getDrizzleDb();
  const clean = sanitizeSchemas(schemas);
  const now = new Date().toISOString();
  await db
    .insert(seguimientoPrefs)
    .values({ userId, schemasJson: JSON.stringify(clean), updatedAt: now })
    .onConflictDoUpdate({
      target: seguimientoPrefs.userId,
      set: { schemasJson: JSON.stringify(clean), updatedAt: now },
    });
}

/**
 * Drops duplicates/blank entries, trims, and caps the list at
 * MAX_SEGUIMIENTO_PREFS — deliberately duplicated from the libsql repo rather
 * than imported, so the sanitizer that shapes persisted data has exactly one
 * definition per driver and cannot drift between them.
 */
function sanitizeSchemas(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const value = item.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
    if (out.length >= MAX_SEGUIMIENTO_PREFS) break;
  }
  return out;
}