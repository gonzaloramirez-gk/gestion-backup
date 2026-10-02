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
 * No advisory lock: the statements key on (task_id, bucket_date), so two
 * concurrent replacements of the SAME task serialize on those rows into one of
 * two consistent outcomes (last committer's whole set wins), and replacements
 * for DIFFERENT tasks touch disjoint rows. What must not happen is a partial
 * replace, and the transaction is what prevents it.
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