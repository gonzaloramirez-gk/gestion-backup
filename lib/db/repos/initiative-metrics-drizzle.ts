/**
 * Initiative metrics repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/initiative-metrics.ts: the precomputed
 * per-initiative/user metrics the baches views read instead of aggregating
 * history at render time (M1.3).
 *
 * The libsql functions stay the live path — see lib/db/driver.ts.
 */
import { randomUUID } from "node:crypto";

import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { initiativeUserMetrics } from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import type {
  InitiativeUserMetric,
  UpsertInitiativeUserMetricInput,
} from "./initiative-metrics";

export type {
  InitiativeMetricSource,
  InitiativeUserMetric,
  UpsertInitiativeUserMetricInput,
} from "./initiative-metrics";

type MetricsRow = typeof initiativeUserMetrics.$inferSelect;

/** The Drizzle transaction handle, inferred from the shared client. */
type DrizzleTx = Parameters<Parameters<ReturnType<typeof getDrizzleDb>["transaction"]>[0]>[0];

/**
 * Lock-key namespace for the per-initiative metrics recompute. Its own seed
 * keeps this family disjoint from the other advisory-lock domains (vacations
 * 8101, supervisor-vacations 8202, ingest-jobs 8301, employee-warnings 8401,
 * sheet-day-time 8501, gap-excess-buckets 8601).
 */
const INITIATIVE_METRICS_LOCK_SEED = 8701;

/**
 * Serializes metrics recomputes of ONE initiative.
 *
 * WHY: libsql/SQLite serializes writers, so the `client.batch` DELETE+INSERT is
 * indivisible; Postgres at READ COMMITTED is not. The DELETE keys on
 * `initiative_id` and locks NO row when the initiative has no metrics yet, so a
 * competing INSERT of an overlapping (initiative_id, user_key) slips past it and
 * one transaction fails on the PK where libsql produced last-writer-wins. The
 * granularity is the initiative_id alone: a key including the user set would
 * take different keys for overlapping sets and leave their shared users
 * unprotected. Transaction-scoped: COMMIT/ROLLBACK releases it.
 */
async function lockInitiativeMetrics(tx: DrizzleTx, initiativeId: string): Promise<void> {
  // A family prefix plus a single field: no separator ambiguity.
  const key = `initiative-metrics:${initiativeId}`;
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, ${INITIATIVE_METRICS_LOCK_SEED}))`,
  );
}

function toMetric(row: MetricsRow): InitiativeUserMetric {
  return normalizeRowTimestamps({
    initiativeId: row.initiativeId,
    userKey: row.userKey,
    source: row.source === "sheet" ? "sheet" : "supabase",
    tasksDone: Number(row.tasksDone),
    sumTaskSeconds: Number(row.sumTaskSeconds),
    avgTaskSeconds: Number(row.avgTaskSeconds),
    bacheSeconds: Number(row.bacheSeconds),
    bacheDays: Number(row.bacheDays),
    avgBacheSeconds: Number(row.avgBacheSeconds),
    computedAt: row.computedAt,
  });
}

/**
 * Recomputes and persists ALL metrics of ONE initiative: DELETE the initiative's
 * rows + INSERT the fresh ones (M1.1/M3.2). A failure of one initiative never
 * touches the others.
 *
 * WRITE, and here the atomicity is REAL rather than incidental — this is the one
 * place a transaction is genuinely required instead of merely nice:
 *
 * The libsql original wraps both statements in `client.batch(statements, "write")`,
 * which libsql executes as ONE transaction. That guarantee is load-bearing: a
 * reader must never observe the window between the DELETE and the INSERTs, or the
 * whole initiative would render as "no metrics" for one frame — and because the
 * table is recomputed in FULL on every sync, a reader that lands in that window
 * would keep the empty result cached. `client.batch()` has no Postgres
 * equivalent, so the same outcome is obtained with `db.transaction()`, which is
 * exactly one transaction: all-or-nothing, readers in READ COMMITTED see the
 * pre-DELETE state until COMMIT and the post-INSERT state after it.
 *
 * CONCURRENCY. The transaction alone is not enough. When the initiative has no
 * rows yet the DELETE locks nothing, so a competing recompute of the SAME
 * initiative can insert an overlapping (initiative_id, user_key) and both commit
 * (or one fails on the PK) where libsql's single writer gave last-writer-wins.
 * The function therefore takes a transaction-scoped advisory lock on the
 * initiative (see INITIATIVE_METRICS_LOCK_SEED) as its first statement;
 * DIFFERENT initiatives touch disjoint rows and never block each other.
 *
 * Re-running with the same data leaves byte-identical rows and no duplicates
 * (M3.1): the PK is (initiative_id, user_key), so the INSERTs cannot fan out.
 */
export async function replaceInitiativeUserMetricsDrizzle(
  initiativeId: string,
  inputs: readonly UpsertInitiativeUserMetricInput[],
): Promise<void> {
  const db = getDrizzleDb();
  const computedAt = new Date().toISOString();
  const values = inputs.map((input) => ({
    initiativeId,
    userKey: input.userKey,
    source: input.source,
    tasksDone: Math.max(0, Math.trunc(input.tasksDone)),
    sumTaskSeconds: Math.max(0, Math.trunc(input.sumTaskSeconds)),
    avgTaskSeconds: input.avgTaskSeconds,
    bacheSeconds: Math.max(0, Math.trunc(input.bacheSeconds)),
    bacheDays: Math.max(0, Math.trunc(input.bacheDays)),
    avgBacheSeconds: input.avgBacheSeconds,
    computedAt: input.computedAt ?? computedAt,
  }));
  await db.transaction(async (tx) => {
    // First statement of the transaction: serialize this initiative before the
    // DELETE, which cannot lock rows that do not exist yet.
    await lockInitiativeMetrics(tx, initiativeId);
    await tx.delete(initiativeUserMetrics).where(eq(initiativeUserMetrics.initiativeId, initiativeId));
    // Chunked like every other bulk insert in this codebase (500) so a large
    // initiative cannot build a statement past Postgres' 65535 bind limit.
    for (let i = 0; i < values.length; i += 500) {
      await tx.insert(initiativeUserMetrics).values(values.slice(i, i + 500));
    }
  });
}

/** Persisted metrics of ONE initiative (PK/index read, no aggregation). */
export async function listInitiativeUserMetricsDrizzle(
  initiativeId: string,
): Promise<InitiativeUserMetric[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(initiativeUserMetrics)
    .where(eq(initiativeUserMetrics.initiativeId, initiativeId))
    .orderBy(asc(initiativeUserMetrics.userKey));
  return rows.map(toMetric);
}

/**
 * Metrics of SEVERAL initiatives in ONE query (the view loads a set). An empty
 * list means no query at all.
 */
export async function listInitiativeUserMetricsByInitiativesDrizzle(
  initiativeIds: readonly string[],
): Promise<InitiativeUserMetric[]> {
  if (initiativeIds.length === 0) return [];
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(initiativeUserMetrics)
    .where(inArray(initiativeUserMetrics.initiativeId, [...initiativeIds]))
    .orderBy(
      asc(initiativeUserMetrics.initiativeId),
      asc(initiativeUserMetrics.userKey),
    );
  return rows.map(toMetric);
}