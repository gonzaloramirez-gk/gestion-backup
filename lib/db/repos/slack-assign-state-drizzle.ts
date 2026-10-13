/**
 * Slack assign greeting state — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/slack-assign-state.ts: one row per
 * (person, ART date) with the follow-up counter. The libsql function stays
 * the live path — nothing here is called by production code yet
 * (see lib/db/driver.ts).
 */
import { and, eq, sql } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { slackAssignGreeted } from "../drizzle-schema";

/**
 * Records one more same-day assignment notification and returns how the
 * person was doing: greetedBefore=false means greet now (first of the day);
 * followupIndex picks the short-variant rotation.
 */
export async function recordAssignNotifiedDrizzle(
  personId: string,
  date: string,
): Promise<{ greetedBefore: boolean; followupIndex: number }> {
  const db = getDrizzleDb();
  const now = new Date().toISOString();
  const existing = await db
    .select({ followups: slackAssignGreeted.followups })
    .from(slackAssignGreeted)
    .where(and(eq(slackAssignGreeted.personId, personId), eq(slackAssignGreeted.date, date)));
  const row = existing[0];
  if (!row) {
    // Plain INSERT, no ON CONFLICT: the libsql contract lets the second
    // concurrent competitor FAIL on the PK and propagates that error, exactly
    // as the original does. This does NOT prevent a double greeting. The
    // caller (lib/services/slack-notifications.ts) catches ANY error from this
    // call, logs it and sends a fallback greeting anyway, so a lost PK race
    // still produces a greeting. The point of this shape is behavioral parity:
    // both drivers surface the same exception to the same caller, and the
    // caller decides what to do with it. DO NOTHING was the divergence — it
    // returned greetedBefore=false to both racers and hid the conflict.
    await db
      .insert(slackAssignGreeted)
      .values({ personId, date, followups: 0, updatedAt: now });
    return { greetedBefore: false, followupIndex: 0 };
  }
  await db
    .update(slackAssignGreeted)
    .set({ followups: sql`${slackAssignGreeted.followups} + 1`, updatedAt: now })
    .where(and(eq(slackAssignGreeted.personId, personId), eq(slackAssignGreeted.date, date)));
  return { greetedBefore: true, followupIndex: row.followups };
}
