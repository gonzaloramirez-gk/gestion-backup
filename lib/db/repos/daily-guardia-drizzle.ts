/**
 * Daily guardia brief — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/daily-guardia.ts: idempotent daily-row
 * claim, completion with fun-fact usage bump, skip marking and the
 * hash-deduped fun-fact cache. The libsql functions stay the live path —
 * nothing here is called by production code yet (see lib/db/driver.ts).
 */
import { createHash, randomUUID } from "node:crypto";

import { and, desc, eq, isNull, lt, ne, or, sql } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { dailyGuardiaFunFacts, dailyGuardiaPosts } from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import { DAILY_GUARDIA_CLAIM_LEASE_MS } from "./daily-guardia";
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
 * La RESERVA previa a la corrida (U4a-2): una fila `pending` con `posting_at`
 * NULL es una RESERVA que todavía no reclamó nadie — filas anteriores a la
 * migración 107, o la fila que crea el pedido manual/UI antes de las 08:59. Es
 * retomable: el PRIMER claim la toma y le escribe la lease fresca; el SEGUNDO ya
 * ve la lease fresca y NO matchea, así que una sola invocación publica. Sin esta
 * condición el claim devolvía `undefined` y el consumidor salteaba, y el parte
 * de ese día nunca salía.
 *
 * La CAÍDA entre reclamar y publicar (lease, U4b): el INSERT escribe
 * `posting_at` y cada retoma lo renueva, así que una fila cuya lease venció
 * (más vieja que `DAILY_GUARDIA_CLAIM_LEASE_MS`, el mismo valor que usa el
 * repo libsql) pertenece a una invocación muerta y la retoma la siguiente. Una
 * fila recién reclamada por una invocación viva NO es retomable por otra:
 * `pending` con `fun_fact_attempted = 0` y lease fresca no matchea ninguna de
 * las condiciones retomables. `created_at` no sirve como lease: la fila se
 * reserva mucho antes de la corrida de las 08:59.
 *
 * RESIDUAL (U4c): retomar una fila CEDIDA (los dos motivos de siempre) NO es
 * exclusivo, igual que en el repo libsql: dos invocaciones concurrentes pueden
 * retomar la misma fila `error` / `fun_fact_attempted = 1` y publicar las dos.
 * La lease no puede gatear esos motivos sin romper el reintento inmediato tras
 * fallar el dato (mismo proceso, segundos después).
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
  // `postingAt` viaja EN el INSERT: si el proceso muere justo después, el
  // reclamo ya dejó rastro y otra invocación lo recupera al vencer la lease.
  const claimedAt = new Date().toISOString();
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
      createdAt: claimedAt,
      postingAt: claimedAt,
    })
    .onConflictDoNothing({ target: dailyGuardiaPosts.calendarDate })
    .returning();
  if (created[0]) return toPost(created[0]);
  // Conflict: resumable when a previous run yielded the row (error / fun fact
  // attempted), when it is an unclaimed RESERVATION (`postingAt IS NULL`), or
  // when its lease EXPIRED. The SET renews the lease; RETURNING * is the claim.
  // `postingAt IS NULL` is listed before the cutoff: SQL NULL < cutoff is NULL,
  // so a reservation would otherwise match neither branch.
  const leaseCutoff = new Date(Date.now() - DAILY_GUARDIA_CLAIM_LEASE_MS).toISOString();
  const resumed = await db
    .update(dailyGuardiaPosts)
    .set({ postingAt: claimedAt })
    .where(
      and(
        eq(dailyGuardiaPosts.calendarDate, input.calendarDate),
        ne(dailyGuardiaPosts.status, "posted"),
        or(
          eq(dailyGuardiaPosts.status, "error"),
          eq(dailyGuardiaPosts.funFactAttempted, 1),
          isNull(dailyGuardiaPosts.postingAt),
          lt(dailyGuardiaPosts.postingAt, leaseCutoff),
        ),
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
