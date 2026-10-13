/**
 * Excess buckets per period (migration 082) — Drizzle (Supabase Postgres)
 * parallel of lib/db/repos/gap-excess-buckets.ts.
 *
 * A bucket is the unit of accumulated excess per (person, task, date, period),
 * already capped at `cap_seconds` (1 h per period, R2). The natural key of the
 * upsert is (task_id, scope_key, bucket_date, period): rewriting the same tuple
 * updates the value and never duplicates (idempotent per run).
 *
 * The libsql functions stay the live path — see lib/db/driver.ts.
 */
import { randomUUID } from "node:crypto";

import { and, asc, eq, gte, inArray, lte, sql } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { gapExcessBuckets } from "../drizzle-schema";
import { EXCESS_CAP_SEC, type ExcessPeriod } from "@/lib/domain/baches";
import type {
  GapExcessBucket,
  UpsertGapExcessBucketInput,
} from "./gap-excess-buckets";

export {
  gapExcessScopeKey,
  type GapExcessBucket,
  type UpsertGapExcessBucketInput,
} from "./gap-excess-buckets";

type BucketRow = typeof gapExcessBuckets.$inferSelect;

function toGapExcessBucket(row: BucketRow): GapExcessBucket {
  return {
    id: row.id,
    scopeKey: row.scopeKey,
    taskId: row.taskId,
    bucketDate: row.bucketDate,
    // The writer only persists the two domain periods; the cast avoids
    // inventing a silent fallback that would mask corrupt data (same rule as
    // the libsql mapper).
    period: row.period as ExcessPeriod,
    excessSeconds: Number(row.excessSeconds),
    capSeconds: Number(row.capSeconds),
    computedAt: row.computedAt,
  };
}

function bucketValues(input: UpsertGapExcessBucketInput) {
  return {
    id: randomUUID(),
    scopeKey: input.scopeKey,
    taskId: input.taskId,
    bucketDate: input.bucketDate,
    period: input.period,
    excessSeconds: Math.max(0, Math.trunc(input.excessSeconds)),
    capSeconds: input.capSeconds ?? EXCESS_CAP_SEC,
    computedAt: input.computedAt ?? new Date().toISOString(),
  };
}

const CONFLICT_TARGET = [
  gapExcessBuckets.taskId,
  gapExcessBuckets.scopeKey,
  gapExcessBuckets.bucketDate,
  gapExcessBuckets.period,
];

/** The Drizzle transaction handle, inferred from the shared client. */
type DrizzleTx = Parameters<Parameters<ReturnType<typeof getDrizzleDb>["transaction"]>[0]>[0];

/**
 * Lock-key namespace for the per-task bucket replace. Its own seed keeps this
 * family disjoint from the other advisory-lock domains (vacations 8101,
 * supervisor-vacations 8202, ingest-jobs 8301, employee-warnings 8401,
 * sheet-day-time 8501). A `hashtextextended` collision between two scopes only
 * makes them serialize against each other — never let both in — so the worst
 * case is contention, not corruption.
 */
const BUCKET_TASK_LOCK_SEED = 8601;

/**
 * Serializes bucket replacements of ONE task.
 *
 * WHY: libsql/SQLite serializes writers, so `DELETE + INSERT` in one batch is
 * indivisible; Postgres at READ COMMITTED is not. The DELETE keys on
 * (task_id, bucket_date) and therefore locks NO row when that partition is
 * empty, so a competing INSERT of the same key is not blocked and both commit
 * — leaving A∪B instead of the last writer's whole replacement. The granularity
 * is the task_id alone: any two replacements that can collide share the task,
 * while a key that included the date set would take different keys for
 * overlapping sets and leave their shared dates unprotected. Transaction-scoped:
 * COMMIT/ROLLBACK releases it.
 */
async function lockBucketTask(tx: DrizzleTx, taskId: string): Promise<void> {
  // A family prefix plus a single field: nothing to concatenate, no ambiguity.
  const key = `gap-excess-buckets:${taskId}`;
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, ${BUCKET_TASK_LOCK_SEED}))`,
  );
}

/**
 * Atomic batch upsert (chunks of 500): one roundtrip per chunk instead of one
 * per bucket, without duplicating rows (the 082 unique index).
 *
 * WRITE: idempotent by construction — `onConflictDoUpdate` on the natural key is
 * resolved by the unique index INSIDE the database, so two concurrent writers of
 * the same bucket serialize on that index rather than racing to insert a
 * duplicate. No read-modify-write and no sequence, so nothing here needs an
 * advisory lock; the unique constraint IS the arbitration.
 *
 * Note the chunking is NOT atomic ACROSS chunks on Postgres (nor is it on
 * libsql's `client.batch` beyond one batch): a failure mid-run leaves the
 * earlier chunks written. That is the original's contract — the table is
 * forward-only and recomputed wholesale — and it is preserved rather than
 * silently upgraded.
 */
export async function upsertGapExcessBucketsDrizzle(
  inputs: readonly UpsertGapExcessBucketInput[],
): Promise<void> {
  if (inputs.length === 0) return;
  const db = getDrizzleDb();
  for (let i = 0; i < inputs.length; i += 500) {
    await db
      .insert(gapExcessBuckets)
      .values(inputs.slice(i, i + 500).map(bucketValues))
      .onConflictDoUpdate({
        target: CONFLICT_TARGET,
        set: {
          excessSeconds: sql`excluded.excess_seconds`,
          capSeconds: sql`excluded.cap_seconds`,
          computedAt: sql`excluded.computed_at`,
        },
      });
  }
}

/**
 * Replaces ONE task's buckets for the GIVEN dates in ONE atomic unit
 * (DELETE by (task_id, bucket_date) + INSERT of the fresh ones): re-syncing a
 * date that ended with no excess erases its old bucket (no stale value ever
 * survives), and re-running with the same data does not duplicate (082 unique).
 * An empty date list writes nothing.
 *
 * WRITE, and here a real transaction is REQUIRED, not merely nice: the DELETE
 * and the INSERTs must be indivisible, or a reader of the baches overview would
 * catch the window where the task has NO bucket for a date (excess reads as
 * zero, a visibly wrong number) — and because that render is cached, the wrong
 * value would stick. The libsql original gets this from
 * `client.batch(statements, "write")`, which libsql runs as one transaction;
 * `client.batch()` has no Postgres equivalent, so the same outcome comes from
 * `db.transaction()`.
 *
 * WRITE, and the transaction alone is NOT enough: it also takes a
 * transaction-scoped advisory lock on the task (see BUCKET_TASK_LOCK_SEED) as
 * its first statement. libsql serializes writers, so its batch cannot
 * interleave, but Postgres does not, and when the partition is EMPTY the DELETE
 * locks no row — a competing INSERT of a different key slips past it and both
 * commit, so the table ends up with A∪B instead of the last writer's whole
 * replacement. The lock restores the serialized outcome for one task; different
 * tasks touch disjoint rows and hold disjoint locks.
 */
export async function replaceGapExcessBucketsForTaskDatesDrizzle(
  taskId: string,
  bucketDates: readonly string[],
  inputs: readonly UpsertGapExcessBucketInput[],
): Promise<void> {
  const dates = [...new Set(bucketDates.filter((date) => typeof date === "string" && date.length > 0))];
  if (dates.length === 0) return;
  const db = getDrizzleDb();
  await db.transaction(async (tx) => {
    // First statement of the transaction: serialize this task before the DELETE,
    // which cannot lock rows that do not exist yet.
    await lockBucketTask(tx, taskId);
    await tx.delete(gapExcessBuckets).where(and(eq(gapExcessBuckets.taskId, taskId), inArray(gapExcessBuckets.bucketDate, dates)));
    if (inputs.length === 0) return;
    for (let i = 0; i < inputs.length; i += 500) {
      await tx
        .insert(gapExcessBuckets)
        .values(inputs.slice(i, i + 500).map(bucketValues))
        .onConflictDoUpdate({
          target: CONFLICT_TARGET,
          set: {
            excessSeconds: sql`excluded.excess_seconds`,
            capSeconds: sql`excluded.cap_seconds`,
            computedAt: sql`excluded.computed_at`,
          },
        });
    }
  });
}

/**
 * Buckets of a date range (optionally narrowed to certain tasks).
 *
 * Today only the tests consume this (writer verification); the excess overview
 * computes LIVE and does not read the 082 table (forward-only, see
 * docs/architecture.md). Kept as the repo's read surface.
 *
 * The `CASE period WHEN 'morning' THEN 0 ELSE 1 END` ordering is valid Postgres
 * as-is (unlike `COLLATE NOCASE`, which is not), so morning rows keep sorting
 * before afternoon ones exactly as on SQLite.
 */
export async function listGapExcessBucketsByRangeDrizzle(
  desde: string,
  hasta: string,
  taskIds?: readonly string[],
): Promise<GapExcessBucket[]> {
  if (taskIds && taskIds.length === 0) return [];
  const db = getDrizzleDb();
  const filters = [
    gte(gapExcessBuckets.bucketDate, desde),
    lte(gapExcessBuckets.bucketDate, hasta),
  ];
  if (taskIds && taskIds.length > 0) filters.push(inArray(gapExcessBuckets.taskId, [...taskIds]));
  const rows = await db
    .select()
    .from(gapExcessBuckets)
    .where(and(...filters))
    .orderBy(
      asc(gapExcessBuckets.bucketDate),
      asc(gapExcessBuckets.taskId),
      asc(gapExcessBuckets.scopeKey),
      sql`CASE ${gapExcessBuckets.period} WHEN 'morning' THEN 0 ELSE 1 END`,
    );
  return rows.map(toGapExcessBucket);
}