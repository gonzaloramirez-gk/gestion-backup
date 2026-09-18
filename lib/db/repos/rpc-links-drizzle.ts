/**
 * RPC person links repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/rpc-links.ts: manual normalized
 * rpc_username -> person links. The normalizer is re-exported from the
 * original (single source of truth). The libsql functions stay the live
 * path — nothing here is called by production code yet (see lib/db/driver.ts).
 */
import { asc, eq, inArray } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { rpcPersonLinks } from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import type { RpcPersonLink } from "./rpc-links";

export { normalizeRpcUsername, type RpcPersonLink } from "./rpc-links";
import { normalizeRpcUsername } from "./rpc-links";

function toLink(row: typeof rpcPersonLinks.$inferSelect): RpcPersonLink {
  return normalizeRowTimestamps({
    rpcUsername: row.rpcUsername,
    personId: row.personId,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  });
}

export async function getRpcPersonLinkDrizzle(rpcUsername: string): Promise<RpcPersonLink | undefined> {
  const key = normalizeRpcUsername(rpcUsername);
  if (!key) return undefined;
  const db = getDrizzleDb();
  const rows = await db.select().from(rpcPersonLinks).where(eq(rpcPersonLinks.rpcUsername, key));
  return rows[0] ? toLink(rows[0]) : undefined;
}

/** Bulk lookup: single IN query, Map of normalized key -> person_id. */
export async function getRpcPersonLinksMapDrizzle(rpcUsernames: string[]): Promise<Map<string, string>> {
  const keys = [...new Set(rpcUsernames.map(normalizeRpcUsername).filter((k) => k.length > 0))];
  const result = new Map<string, string>();
  if (keys.length === 0) return result;
  const db = getDrizzleDb();
  const rows = await db.select().from(rpcPersonLinks).where(inArray(rpcPersonLinks.rpcUsername, keys));
  for (const row of rows) {
    if (!result.has(row.rpcUsername)) result.set(row.rpcUsername, row.personId);
  }
  return result;
}

/** Creates or reassigns the manual link (upsert by normalized PK). */
export async function upsertRpcPersonLinkDrizzle(
  rpcUsername: string,
  personId: string,
  createdBy: string | null,
): Promise<void> {
  const key = normalizeRpcUsername(rpcUsername);
  const now = new Date().toISOString();
  const db = getDrizzleDb();
  await db
    .insert(rpcPersonLinks)
    .values({ rpcUsername: key, personId, createdBy, createdAt: now })
    .onConflictDoUpdate({
      target: rpcPersonLinks.rpcUsername,
      set: { personId, createdBy, createdAt: now },
    });
}

export async function deleteRpcPersonLinkDrizzle(rpcUsername: string): Promise<void> {
  const key = normalizeRpcUsername(rpcUsername);
  if (!key) return;
  const db = getDrizzleDb();
  await db.delete(rpcPersonLinks).where(eq(rpcPersonLinks.rpcUsername, key));
}

/** Every link, ordered by username (audit). */
export async function listRpcPersonLinksDrizzle(): Promise<RpcPersonLink[]> {
  const db = getDrizzleDb();
  const rows = await db.select().from(rpcPersonLinks).orderBy(asc(rpcPersonLinks.rpcUsername));
  return rows.map(toLink);
}
