/**
 * Daily guardia brief — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/daily-guardia.ts: idempotent daily-row
 * claim, completion with fun-fact usage bump, skip marking and the
 * hash-deduped fun-fact cache. The libsql functions stay the live path —
 * nothing here is called by production code yet (see lib/db/driver.ts).
 */
import { createHash, randomUUID } from "node:crypto";

import { desc, eq, sql } from "drizzle-orm";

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
 * Idempotent daily-row claim. When the row exists (worker restarted
 * mid-run), the existing row is returned to resume or skip it.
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
}): Promise<DailyGuardiaPost> {
  const db = getDrizzleDb();
  await db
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
    .onConflictDoNothing({ target: dailyGuardiaPosts.calendarDate });
  const post = await getDailyGuardiaPostDrizzle(input.calendarDate);
  if (!post) throw new Error("No se pudo reservar el parte diario");
  return post;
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
