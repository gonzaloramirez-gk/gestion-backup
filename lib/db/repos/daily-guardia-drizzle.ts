/**
 * Daily guardia brief — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/daily-guardia.ts: idempotent daily-row
 * claim, completion with fun-fact usage bump, skip marking and the
 * hash-deduped fun-fact cache. The libsql functions stay the live path —
 * nothing here is called by production code yet (see lib/db/driver.ts).
 */
import { createHash, randomUUID } from "node:crypto";

import { and, desc, eq, ne, or, sql } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { dailyGuardiaFunFacts, dailyGuardiaPosts } from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import type { DailyGuardiaPost, DailyGuardiaStatus } from "./daily-guardia";

export { hashFunFact, type DailyGuardiaPost, type DailyGuardiaStatus } from "./daily-guardia";

type PostRow = typeof dailyGuardiaPosts.$inferSelect;

function toPost(row: PostRow): DailyGuardiaPost {
  return normalizeRowTimestamps({
    calendarDate: row.calendarDate,
    businessDayIndex: Number(row.businessDayIndex),
    supersGroupKey: row.supersGroupKey,
    supersLabel: row.supersLabel,
    ignawebGroupKey: row.ignawebGroupKey,
    ignawebLabel: row.ignawebLabel,
    funFactId: row.funFactId,
    funFactAttempted: Number(row.funFactAttempted ?? 0) === 1,
    slackChannelId: row.slackChannelId,
    slackTs: row.slackTs,
    status: row.status as DailyGuardiaStatus,
    error: row.error,
    renderedText: row.renderedText,
    requestedBy: row.requestedBy,
    createdAt: row.createdAt,
    postedAt: row.postedAt,
  });
}

export async function getDailyGuardiaPostDrizzle(calendarDate: string): Promise<DailyGuardiaPost | undefined> {
  const db = getDrizzleDb();
  const rows = await db.select().from(dailyGuardiaPosts).where(eq(dailyGuardiaPosts.calendarDate, calendarDate));
  return rows[0] ? toPost(rows[0]) : undefined;
}

/**
 * Idempotent daily-row claim.
 *
 * Ownership is the RESULT of the statement, never a re-read: the INSERT ...
 * ON CONFLICT DO NOTHING RETURNING * hands the row to the caller that actually
 * CREATED it. A caller that hit the conflict created nothing, so it must NOT
 * claim the row and publish over it. The previous version re-read the row and
 * returned it to BOTH callers, so two concurrent invocations both posted.
 *
 * A row left by a PREVIOUS run is resumable only when that run explicitly
 * yielded it: `status = 'error'` (the Slack post failed) or `status = 'pending'
 * AND fun_fact_attempted = 1` (the fun-fact API was attempted and the run
 * deferred). A fresh row created concurrently is `pending` with
 * `fun_fact_attempted = 0`, so the caller that lost the INSERT gets `undefined`
 * and skips instead of resuming a row it does not own. Single-caller behaviour
 * is unchanged: it either creates the row or resumes a yielded one.
 *
 * RESIDUAL (U4b): resuming a pre-existing yielded row is NOT exclusive. Without
 * a `running` state or a `posting_at` lease column there is no durable way to
 * tell two concurrent invocations apart, so both can resume and post the same
 * day. The missing form is `status = 'running'` with a CHECK widened to allow
 * it (or a `posting_at` column), set atomically by the resume UPDATE.
 */
export async function claimDailyGuardiaPostDrizzle(input: {
  calendarDate: string
  businessDayIndex: number
  supersGroupKey: string
  supersLabel: string
  ignawebGroupKey: string
  ignawebLabel: string
  slackChannelId: string
  requestedBy?: string
}): Promise<DailyGuardiaPost | undefined> {
  const db = getDrizzleDb();
  const created = await db
    .insert(dailyGuardiaPosts)
    .values({
      calendarDate: input.calendarDate,
      businessDayIndex: input.businessDayIndex,
      supersGroupKey: input.supersGroupKey,
      supersLabel: input.supersLabel,
      ignawebGroupKey: input.ignawebGroupKey,
      ignawebLabel: input.ignawebLabel,
      slackChannelId: input.slackChannelId,
      requestedBy: input.requestedBy ?? "worker",
      createdAt: new Date().toISOString(),
    })
    .onConflictDoNothing({ target: dailyGuardiaPosts.calendarDate })
    .returning();
  if (created[0]) return toPost(created[0]);
  // Conflict: only a row a previous run explicitly yielded is resumable. The
  // no-op SET makes the UPDATE a claim returning the matched row (RETURNING *).
  const resumed = await db
    .update(dailyGuardiaPosts)
    .set({ error: sql`${dailyGuardiaPosts.error}` })
    .where(
      and(
        eq(dailyGuardiaPosts.calendarDate, input.calendarDate),
        ne(dailyGuardiaPosts.status, "posted"),
        or(eq(dailyGuardiaPosts.status, "error"), eq(dailyGuardiaPosts.funFactAttempted, 1)),
      ),
    )
    .returning();
  if (!resumed[0]) return undefined;
  return toPost(resumed[0]);
}

export async function completeDailyGuardiaPostDrizzle(
  calendarDate: string,
  input: {
    ok: boolean
    slackTs?: string | null
    funFactId?: string | null
    renderedText?: string | null
    error?: string | null
  },
): Promise<void> {
  const db = getDrizzleDb();
  const now = new Date().toISOString();
  const status = input.ok ? "posted" : "error";
  // COALESCE / CASE against the live column INSIDE the UPDATE, exactly like
  // the libsql statement. Reading first and preserving `row.*` lets a
  // concurrent completion be rolled back to stale slack_ts / fun_fact_id /
  // rendered_text / posted_at. No existence pre-check either: libsql just runs
  // the UPDATE, which is a no-op when the date has no row.
  await db
    .update(dailyGuardiaPosts)
    .set({
      status,
      slackTs: sql`COALESCE(${input.slackTs ?? null}, ${dailyGuardiaPosts.slackTs})`,
      funFactId: sql`COALESCE(${input.funFactId ?? null}, ${dailyGuardiaPosts.funFactId})`,
      renderedText: sql`COALESCE(${input.renderedText ?? null}, ${dailyGuardiaPosts.renderedText})`,
      error: input.error ?? null,
      postedAt: sql`CASE WHEN ${status} = 'posted' THEN ${now} ELSE ${dailyGuardiaPosts.postedAt} END`,
    })
    .where(eq(dailyGuardiaPosts.calendarDate, calendarDate));
  if (input.ok && input.funFactId) {
    await db
      .update(dailyGuardiaFunFacts)
      .set({
        useCount: sql`${dailyGuardiaFunFacts.useCount} + 1`,
        lastUsedAt: now,
      })
      .where(eq(dailyGuardiaFunFacts.id, input.funFactId));
  }
}

/**
 * Marks the fun fact as attempted-and-failed without posting: the row stays
 * pending and the next run ships without a fact, without retrying the API.
 */
export async function markDailyGuardiaFactAttemptedDrizzle(
  calendarDate: string,
  error: string,
): Promise<void> {
  const db = getDrizzleDb();
  await db
    .update(dailyGuardiaPosts)
    .set({ funFactAttempted: 1, error })
    .where(eq(dailyGuardiaPosts.calendarDate, calendarDate));
}

/** Deletes one date's brief. For manual operational resend only. */
export async function deleteDailyGuardiaPostDrizzle(calendarDate: string): Promise<void> {
  const db = getDrizzleDb();
  await db.delete(dailyGuardiaPosts).where(eq(dailyGuardiaPosts.calendarDate, calendarDate));
}

export async function markDailyGuardiaSkippedDrizzle(calendarDate: string, reason: string): Promise<void> {
  const db = getDrizzleDb();
  await db
    .insert(dailyGuardiaPosts)
    .values({
      calendarDate,
      businessDayIndex: -1,
      supersGroupKey: "",
      supersLabel: "",
      ignawebGroupKey: "",
      ignawebLabel: "",
      slackChannelId: "",
      status: "skipped",
      error: reason,
      requestedBy: "worker",
      createdAt: new Date().toISOString(),
    })
    .onConflictDoUpdate({
      target: dailyGuardiaPosts.calendarDate,
      set: { status: "skipped", error: reason },
    });
}

function hashFunFactLocal(text: string): string {
  return createHash("sha256").update(text.replace(/\s+/g, " ").trim()).digest("hex");
}

/** Saves the fun fact once per hash, returns its id. Usage counts on post. */
export async function upsertDailyGuardiaFunFactDrizzle(input: {
  factText: string
  lang?: string
  source?: string | null
}): Promise<{ id: string; created: boolean }> {
  const factText = input.factText.replace(/\s+/g, " ").trim();
  if (!factText) throw new Error("Dato curioso vacío");
  const hash = hashFunFactLocal(factText);
  const db = getDrizzleDb();
  const existing = await db
    .select({ id: dailyGuardiaFunFacts.id })
    .from(dailyGuardiaFunFacts)
    .where(eq(dailyGuardiaFunFacts.factHash, hash));
  if (existing[0]) return { id: existing[0].id, created: false };
  const id = randomUUID();
  await db
    .insert(dailyGuardiaFunFacts)
    .values({
      id,
      factText,
      factHash: hash,
      lang: input.lang ?? "es",
      source: input.source ?? null,
      firstSeenAt: new Date().toISOString(),
      useCount: 0,
    })
    .onConflictDoNothing({ target: dailyGuardiaFunFacts.factHash });
  const raced = await db
    .select({ id: dailyGuardiaFunFacts.id })
    .from(dailyGuardiaFunFacts)
    .where(eq(dailyGuardiaFunFacts.factHash, hash));
  return { id: raced[0]?.id ?? id, created: (raced[0]?.id ?? id) === id };
}

export async function listDailyGuardiaPostsDrizzle(limit = 30): Promise<DailyGuardiaPost[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(dailyGuardiaPosts)
    .orderBy(desc(dailyGuardiaPosts.calendarDate))
    .limit(Math.max(1, Math.min(100, limit)));
  return rows.map(toPost);
}
