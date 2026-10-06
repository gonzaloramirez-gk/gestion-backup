/**
 * Async ingest job queue (migration 079) — Drizzle (Supabase Postgres)
 * parallel of lib/db/repos/ingest-jobs.ts.
 *
 * Mirrors the weekend_sync_requests pattern: parallel per-planilla lanes, a
 * global FIFO by created_at, a retry budget and a stale-running reclaim.
 *
 * WHY THE CLAIM IS NOT A COPY OF THE libsql ONE
 * The libsql claim is "SELECT the oldest eligible pending row", then a
 * conditional `UPDATE ... WHERE id = ? AND status = 'pending'` whose
 * affected-row count decides ownership. That is atomic ONLY because SQLite
 * serializes writers: no other writer can interleave between the SELECT and the
 * UPDATE. Postgres does not serialize writers, so the read-then-write has two
 * distinct races, and only ONE of them is already covered:
 *
 *   1. Two lanes SELECT THE SAME ROW. This one IS safe to copy: the conditional
 *      UPDATE re-checks `status = 'pending'` under the row lock, so the loser's
 *      UPDATE matches 0 rows. No change needed.
 *   2. The PER-PLANILLA LOCK — the real hazard. The guard is
 *      `NOT EXISTS (another running job of the same planilla)`. Two lanes that
 *      SELECT DIFFERENT pending rows of the SAME planilla both read "this lane is
 *      free" and both commit, so the planilla pushes twice in parallel. That is
 *      precisely the invariant the queue exists to hold, and the conditional
 *      UPDATE cannot see it because the conflicting row is not the row being
 *      updated.
 *
 * MECHANISM: the whole claim runs inside ONE transaction that takes a
 * transaction-scoped ADVISORY LOCK over the planilla lane
 * (`pg_advisory_xact_lock(hashtextextended('ingest-jobs:<planilla>', seed))`) —
 * the same primitive the VR-5 vacation guard uses. Postgres itself serializes
 * the lock, so the loser WAITS instead of racing, and because READ COMMITTED
 * takes a fresh snapshot per statement, the loser's lane check — issued AFTER it
 * acquires the lock — observes the winner's committed `running` row and skips
 * that planilla. The conditional UPDATE is kept as a second line of defense
 * (0 rows affected means a concurrent lane won), so the outcome still holds if
 * the lock granularity is ever widened. The lock is transaction-scoped: COMMIT
 * or ROLLBACK (including a crash) always releases it, so no lane is ever held
 * hostage by a dead worker.
 *
 * Granularity is the PLANILLA, not the job: the invariant is "one planilla never
 * drains twice in parallel", so a lane-wide key is what makes the
 * check-then-write indivisible — per-JOB keys would NOT stop two jobs of one
 * planilla from being claimed together. Claims are a handful per drain tick, so
 * serializing one lane costs nothing measurable.
 *
 * The libsql functions stay the live path (see lib/db/driver.ts).
 */
import { randomUUID } from "node:crypto";

import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  lt,
  min,
  ne,
  notInArray,
  sql,
} from "drizzle-orm";

import { getDrizzleDb, type DrizzleDb } from "../drizzle";
import { ingestJobs } from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import type { SheetsIngestBody } from "../../services/sheets-ingest";
import { INGEST_JOB_MAX_ATTEMPTS, INGEST_JOB_STALE_RUNNING_MS } from "./ingest-jobs";
import type { IngestJob, IngestJobStatus } from "./ingest-jobs";

export {
  INGEST_JOB_MAX_ATTEMPTS,
  INGEST_JOB_STALE_RUNNING_MS,
  type IngestJob,
  type IngestJobStatus,
} from "./ingest-jobs";

type IngestJobRow = typeof ingestJobs.$inferSelect;

/** The Drizzle transaction handle, inferred from the shared client. */
type DrizzleTx = Parameters<Parameters<ReturnType<typeof getDrizzleDb>["transaction"]>[0]>[0];

/** Anything a read helper can run on: the pooled client or an open transaction. */
type DrizzleExecutor = DrizzleDb | DrizzleTx;

/**
 * Lock-key namespace for the ingest queue. Its own seed keeps it disjoint from
 * the vacations cell locks (different module, different seed): a hash collision
 * would only make two unrelated lanes serialize against each other, never let
 * both in.
 */
const LANE_LOCK_SEED = 8301;

/**
 * Takes a planilla lane's claim lock. Valid only inside a transaction: the lock
 * is released by COMMIT or ROLLBACK, never by an application-level statement.
 * Re-entrant within a session, so re-locking the same lane in one claim is a
 * no-op rather than a deadlock.
 */
async function lockLane(executor: DrizzleExecutor, planilla: string): Promise<void> {
  await executor.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`ingest-jobs:${planilla}`}, ${LANE_LOCK_SEED}))`,
  );
}

function toJob(row: IngestJobRow): IngestJob {
  return normalizeRowTimestamps({
    id: row.id,
    planilla: row.planilla,
    payload: row.payload,
    status: row.status as IngestJobStatus,
    attempts: Number(row.attempts ?? 0),
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    result: row.result,
  });
}

/**
 * Enqueues a validated ingest body for async processing. Mirrors
 * ingest-jobs.ts `enqueueIngestJob`: the body was already validated at the HTTP
 * edge and is stored as JSON for the drain loop to re-parse.
 */
export async function enqueueIngestJobDrizzle(
  planilla: string,
  body: SheetsIngestBody,
): Promise<IngestJob> {
  const db = getDrizzleDb();
  const now = new Date().toISOString();
  const id = randomUUID();
  await db.insert(ingestJobs).values({
    id,
    planilla,
    payload: JSON.stringify(body),
    status: "pending",
    attempts: 0,
    createdAt: now,
    startedAt: null,
    finishedAt: null,
    result: null,
  });
  const rows = await db.select().from(ingestJobs).where(eq(ingestJobs.id, id));
  if (!rows[0]) throw new Error("Could not read back the enqueued ingest job");
  return toJob(rows[0]);
}

/** Never throws: a missing/unreadable job degrades to undefined. */
export async function getIngestJobDrizzle(id: string): Promise<IngestJob | undefined> {
  const rows = await getDrizzleDb()
    .select()
    .from(ingestJobs)
    .where(eq(ingestJobs.id, id))
    .catch(() => []);
  return rows[0] ? toJob(rows[0]) : undefined;
}

/** Pending count for health/debug (never throws: degradation over failure). */
export async function countPendingIngestJobsDrizzle(): Promise<number> {
  const rows = await getDrizzleDb()
    .select({ n: count() })
    .from(ingestJobs)
    .where(inArray(ingestJobs.status, ["pending", "running"]))
    .catch(() => []);
  return Number(rows[0]?.n ?? 0);
}

/**
 * Age in seconds of the OLDEST pending job (`running` counts as pending: it is
 * still waiting to leave the lock). `null` = empty. Mirrors ingest-jobs.ts
 * `oldestPendingIngestAgeSeconds`.
 */
export async function oldestPendingIngestAgeSecondsDrizzle(): Promise<number | null> {
  const rows = await getDrizzleDb()
    .select({ oldest: min(ingestJobs.createdAt) })
    .from(ingestJobs)
    .where(inArray(ingestJobs.status, ["pending", "running"]))
    .catch(() => [] as Array<{ oldest: string | null }>);
  const oldest = rows[0]?.oldest;
  if (!oldest) return null;
  const normalized = normalizeRowTimestamps({ oldest }).oldest;
  const ageMs = Date.now() - new Date(normalized).getTime();
  return Number.isFinite(ageMs) && ageMs >= 0 ? Math.round(ageMs / 1000) : 0;
}

/**
 * `running` jobs past the stale window: not work in progress, but a hang (or a
 * worker that died mid-claim). Read before reclaiming so the worker can log
 * WHAT it freed. Mirrors ingest-jobs.ts `listStaleRunningIngestJobs`.
 */
export async function listStaleRunningIngestJobsDrizzle(
  nowMs: number = Date.now(),
): Promise<Array<{ id: string; planilla: string; startedAt: string }>> {
  const cutoff = new Date(nowMs - INGEST_JOB_STALE_RUNNING_MS).toISOString();
  const rows = await getDrizzleDb()
    .select({ id: ingestJobs.id, planilla: ingestJobs.planilla, startedAt: ingestJobs.startedAt })
    .from(ingestJobs)
    .where(
      and(
        eq(ingestJobs.status, "running"),
        isNotNull(ingestJobs.startedAt),
        lt(ingestJobs.startedAt, cutoff),
      ),
    )
    .orderBy(asc(ingestJobs.startedAt))
    .catch(() => [] as Array<{ id: string; planilla: string; startedAt: string | null }>);
  return rows.map((row) => ({
    id: row.id,
    planilla: row.planilla,
    startedAt: row.startedAt ?? "",
  }));
}

/**
 * Reclaims orphaned running jobs (worker died mid-claim) back to pending so the
 * next claim picks them up. Attempts already count the stale run against the
 * retry budget — a job that keeps crashing still ends in error.
 *
 * ONE statement, so it needs no arbitration: Postgres evaluates the predicate
 * and takes each row lock atomically, and a job a live worker still owns is
 * protected by `started_at < cutoff` because a fresh claim has a later stamp.
 */
export async function reclaimStaleIngestJobsDrizzle(nowMs: number = Date.now()): Promise<number> {
  const cutoff = new Date(nowMs - INGEST_JOB_STALE_RUNNING_MS).toISOString();
  const reclaimed = await getDrizzleDb()
    .update(ingestJobs)
    .set({ status: "pending", startedAt: null })
    .where(
      and(
        eq(ingestJobs.status, "running"),
        isNotNull(ingestJobs.startedAt),
        lt(ingestJobs.startedAt, cutoff),
      ),
    )
    .returning({ id: ingestJobs.id })
    .catch(() => [] as Array<{ id: string }>);
  return reclaimed.length;
}

/** Claims the oldest pending job whose planilla has no running job. */
export async function claimNextIngestJobDrizzle(): Promise<IngestJob | undefined> {
  return claimNextIngestJobExcludingDrizzle([]);
}

/**
 * Same as claimNextIngestJobDrizzle but skips planillas with a lane already
 * draining in this process (the worker's per-planilla in-flight set). The
 * DB-level running-job guard still applies on top, so this stays correct across
 * processes and restarts.
 */
export async function claimNextIngestJobExcludingDrizzle(
  excludedPlanillas: readonly string[],
): Promise<IngestJob | undefined> {
  const excluded = [...new Set(excludedPlanillas)].filter((p) => p.trim().length > 0);
  return claimOldestEligibleDrizzle(excluded.length > 0 ? excluded : undefined);
}

/**
 * Claims the oldest pending job of ONE planilla (per-planilla lane drain).
 * Returns undefined when nothing is pending or the planilla already has a
 * running job elsewhere.
 */
export async function claimNextIngestJobForPlanillaDrizzle(
  planilla: string,
): Promise<IngestJob | undefined> {
  return claimOldestEligibleDrizzle(undefined, planilla);
}

/** True when no OTHER job of `planilla` is currently running. */
async function laneIsFree(tx: DrizzleTx, planilla: string, candidateId: string): Promise<boolean> {
  const running = await tx
    .select({ id: ingestJobs.id })
    .from(ingestJobs)
    .where(
      and(
        eq(ingestJobs.status, "running"),
        eq(ingestJobs.planilla, planilla),
        ne(ingestJobs.id, candidateId),
      ),
    )
    .limit(1);
  return running.length === 0;
}

/**
 * The DB-arbitrated claim; see the module header for why the libsql
 * read-then-write is not reproduced verbatim.
 *
 * Candidate selection and the ownership UPDATE share ONE transaction that
 * holds the planilla lane lock, so no second lane can observe a free lane while
 * this one sits between its SELECT and its UPDATE. Candidates are read with
 * `FOR UPDATE SKIP LOCKED`: when another lane already holds the oldest row, the
 * scan skips it and returns the next one instead of blocking (the libsql
 * original never had this contention to resolve — SQLite serialized writers).
 *
 * A planilla found busy is added to the excluded set and the scan repeats, which
 * reproduces the original's "oldest job whose planilla is FREE" ordering exactly
 * (the original expressed it as a `NOT IN (SELECT planilla ... status='running')`
 * subquery inside the same SELECT). The loop is naturally bounded: `busy` only
 * grows and is excluded from the next candidate query, so no planilla is offered
 * twice.
 *
 * `planilla` scopes the search to a single lane; `excluded` drops lanes the
 * caller already holds in-process.
 */
async function claimOldestEligibleDrizzle(
  excluded?: readonly string[],
  planilla?: string,
): Promise<IngestJob | undefined> {
  const db = getDrizzleDb();
  return db.transaction(async (tx) => {
    // A lane-scoped claim knows its lane up front, so the lock is taken BEFORE
    // any read — nothing can slip into the lane while we look at it.
    if (planilla !== undefined) await lockLane(tx, planilla);

    const busy = new Set<string>(excluded ?? []);
    for (;;) {
      const filters = [eq(ingestJobs.status, "pending")];
      if (planilla !== undefined) filters.push(eq(ingestJobs.planilla, planilla));
      if (busy.size > 0) filters.push(notInArray(ingestJobs.planilla, [...busy]));

      const candidates = await tx
        .select()
        .from(ingestJobs)
        .where(and(...filters))
        .orderBy(asc(ingestJobs.createdAt))
        .limit(1)
        .for("update", { skipLocked: true });
      const next = candidates[0];
      if (!next) return undefined;

      // Re-entrant, so this is a no-op in the lane-scoped path.
      await lockLane(tx, next.planilla);

      // Re-validate the lane UNDER the lock: another lane may have committed a
      // running job for this planilla between our read and the lock.
      if (!(await laneIsFree(tx, next.planilla, next.id))) {
        busy.add(next.planilla);
        continue;
      }

      const now = new Date().toISOString();
      const claimed = await tx
        .update(ingestJobs)
        .set({ status: "running", startedAt: now, attempts: sql`${ingestJobs.attempts} + 1` })
        .where(and(eq(ingestJobs.id, next.id), eq(ingestJobs.status, "pending")))
        .returning();
      const row = claimed[0];
      // 0 rows means a concurrent lane won. Never return a job this lane does
      // not own; skip this planilla so the retry makes progress.
      if (!row) {
        busy.add(next.planilla);
        continue;
      }
      return toJob(row);
    }
  });
}

/** Marks the job terminal (done/error) with a truncated human-readable result. */
export async function completeIngestJobDrizzle(
  id: string,
  ok: boolean,
  result: string,
): Promise<void> {
  await getDrizzleDb()
    .update(ingestJobs)
    .set({
      status: ok ? "done" : "error",
      finishedAt: new Date().toISOString(),
      result: result.slice(0, 500),
    })
    .where(eq(ingestJobs.id, id));
}

/**
 * Records a transient failure: requeues to pending until the attempts budget
 * runs out, then marks error. Backoff is the poll interval itself (the drain
 * only runs every INGEST_POLL_MS), so a failing job retries at most once per
 * tick, INGEST_JOB_MAX_ATTEMPTS times total.
 *
 * The libsql original READS the job and only THEN decides, which on SQLite is
 * safe only because writers serialize. Here the budget decision is folded into
 * the requeue statement itself: `WHERE id = ? AND attempts < MAX_ATTEMPTS`. That
 * predicate is evaluated by Postgres while holding the row lock, so two
 * concurrent failures of the same job cannot both observe `attempts < MAX` and
 * both requeue past the budget — the loser's statement matches 0 rows and falls
 * through to the terminal write. Note the predicate deliberately does NOT test
 * `status`: the original requeues from whatever status the row has (normally
 * `running`, since the failing lane owns it), and narrowing that would change
 * behavior.
 *
 * The follow-up read exists only to build the `reintentos agotados (N)` message
 * and to distinguish "job is gone" from "job is out of budget" — the STATE
 * transition above was already arbitrated by the database.
 */
export async function failIngestJobDrizzle(id: string, result: string): Promise<void> {
  const db = getDrizzleDb();
  const truncated = result.slice(0, 500);
  const requeued = await db
    .update(ingestJobs)
    .set({ status: "pending", startedAt: null, result: truncated })
    .where(and(eq(ingestJobs.id, id), lt(ingestJobs.attempts, INGEST_JOB_MAX_ATTEMPTS)))
    .returning({ attempts: ingestJobs.attempts });
  if (requeued.length > 0) return;
  const current = await getIngestJobDrizzle(id);
  if (!current) return;
  if (current.attempts >= INGEST_JOB_MAX_ATTEMPTS) {
    await completeIngestJobDrizzle(id, false, `reintentos agotados (${current.attempts}): ${result}`);
    return;
  }
  // Out of budget is the only reason the guarded UPDATE can miss while the row
  // still exists, so reaching here means a concurrent writer moved the row; the
  // unconditional write matches the original's last-resort behavior.
  await db
    .update(ingestJobs)
    .set({ status: "pending", startedAt: null, result: truncated })
    .where(eq(ingestJobs.id, id));
}

/** Latest jobs, newest first (status polling / debugging). */
export async function listIngestJobsDrizzle(limit = 50): Promise<IngestJob[]> {
  const rows = await getDrizzleDb()
    .select()
    .from(ingestJobs)
    .orderBy(desc(ingestJobs.createdAt))
    .limit(limit);
  return rows.map(toJob);
}