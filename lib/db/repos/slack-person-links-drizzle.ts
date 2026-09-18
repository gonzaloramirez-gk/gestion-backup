/**
 * Slack person links repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/slack-person-links.ts: manual
 * slack_user_id -> person links. The libsql functions stay the live path —
 * nothing here is called by production code yet (see lib/db/driver.ts).
 */
import { asc, eq } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { slackPersonLinks } from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import type { SlackPersonLink } from "./slack-person-links";

function toLink(row: typeof slackPersonLinks.$inferSelect): SlackPersonLink {
  return normalizeRowTimestamps({
    slackUserId: row.slackUserId,
    personId: row.personId,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  });
}

export async function getSlackPersonLinkDrizzle(slackUserId: string): Promise<SlackPersonLink | undefined> {
  const key = slackUserId.trim();
  if (!key) return undefined;
  const db = getDrizzleDb();
  const rows = await db.select().from(slackPersonLinks).where(eq(slackPersonLinks.slackUserId, key));
  return rows[0] ? toLink(rows[0]) : undefined;
}

/** Creates or reassigns the manual link (upsert by PK). */
export async function upsertSlackPersonLinkDrizzle(
  slackUserId: string,
  personId: string,
  createdBy: string | null,
): Promise<void> {
  const key = slackUserId.trim();
  if (!key) return;
  const now = new Date().toISOString();
  const db = getDrizzleDb();
  await db
    .insert(slackPersonLinks)
    .values({ slackUserId: key, personId, createdBy, createdAt: now })
    .onConflictDoUpdate({
      target: slackPersonLinks.slackUserId,
      set: { personId, createdBy, createdAt: now },
    });
}

export async function deleteSlackPersonLinkDrizzle(slackUserId: string): Promise<void> {
  const key = slackUserId.trim();
  if (!key) return;
  const db = getDrizzleDb();
  await db.delete(slackPersonLinks).where(eq(slackPersonLinks.slackUserId, key));
}

/** Every link, ordered by slack_user_id (audit). */
export async function listSlackPersonLinksDrizzle(): Promise<SlackPersonLink[]> {
  const db = getDrizzleDb();
  const rows = await db.select().from(slackPersonLinks).orderBy(asc(slackPersonLinks.slackUserId));
  return rows.map(toLink);
}
