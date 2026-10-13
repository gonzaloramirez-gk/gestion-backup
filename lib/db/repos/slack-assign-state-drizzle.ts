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
    // Plain INSERT, no ON CONFLICT: libsql lets the second concurrent
    // competitor FAIL on the PK and propagates that error to the caller (the
    // failure IS the signal that someone already greeted). DO NOTHING returned
    // greetedBefore=false to both racers and lost that signal.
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
