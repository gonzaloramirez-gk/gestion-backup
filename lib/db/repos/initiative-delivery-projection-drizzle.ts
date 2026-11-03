/**
 * Initiative delivery aggregate/projection maintenance — Drizzle (Supabase
 * Postgres) parallel.
 *
 * Drizzle mirror of the write-path maintenance primitive that lives in
 * lib/db/repos/initiatives.ts: `recomputeDeliveryDaily` plus the two helpers it
 * is driven by (`dirtyProjectionStatement` and `capturePreviousPartitions`).
 * It RE-APPLIES the shared pure folds (`lib/domain/delivery-daily`) over each
 * partition's RAW rows — never an incremental delta — so an
 * `attempt_number > 1` insert cannot diverge the stored counts, and the boot
 * backfill (lib/db/backfill-delivery-daily.ts) and this maintenance can never
 * disagree: one fold, one source of truth.
 *
 * Batch semantics (the one real engine divergence, see {@link recomputeDeliveryDailyDrizzle}):
 * the original wraps its statements in `client.batch()` and explicitly forbids
 * `transaction()` because of an orphan-connection bug in the libsql client
 * (see the comment in initiatives.ts `upsertDeliveriesBatch`). Postgres has no
 * such problem and Drizzle's `db.transaction` IS the atomic-batch primitive, so
 * that is what this port uses. Same guarantee: every statement commits or none
 * does, so a reader never sees a half-built partition.
 *
 * The generation guard is the other deliberate difference. The original forces
 * a `json_extract('invalid-json')` SQLITE_ERROR to roll the batch back when a
 * concurrent raw write bumped the partition generation. There is no portable
 * way to raise a "user" error from a SELECT in Postgres, so this port takes a
 * `SELECT ... FOR UPDATE` row lock on the marker instead, verifies the captured
 * generation and throws (rolling the transaction back) on a mismatch. Outcome
 * preserved — never publish a stale projection and never falsely clear `dirty`
 * — with the side effect that a racing writer now blocks on the marker row
 * rather than winning the race; it bumps the generation right after this
 * transaction commits, and the next sync repairs the partition.
 */
import { randomUUID } from "node:crypto";

import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import {
  gapExcessBuckets,
  initiativeDailyGapStats,
  initiativeDeliveries,
  initiativeDeliveryDaily,
  initiativeDeliveryProjection,
  initiativeDeliveryProjectionDirty,
  initiativeUserTimeDays,
  initiatives,
  people,
} from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import { EXCESS_CAP_SEC, SUPABASE_MAX_GAP_TOLERANCE_SECONDS } from "@/lib/domain/baches";
import {
  foldDeliveryDaily,
  foldDeliveryExcessBuckets,
  foldDeliveryGapStats,
} from "@/lib/domain/delivery-daily";
import { normalizePersonName } from "@/lib/domain/person";
import { foldDeliveryUserDayUnion } from "@/lib/domain/user-day-time";
import { getRpcPersonLinksMapDrizzle } from "./rpc-links-drizzle";
import { normalizeRpcUsername, rpcEmailOf, type RpcMatch } from "./rpc-links";

/** The Drizzle transaction handle, inferred from the shared client. */
type DrizzleTx = Parameters<Parameters<ReturnType<typeof getDrizzleDb>["transaction"]>[0]>[0];

/**
 * Raw `initiative_deliveries` row in the snake_case shape the pure folds and the
 * projection tuple expect — the same projection initiatives.ts reads with its
 * raw SELECT, with `submitted_at` normalized to the libsql ISO form so stored
 * timestamps and JSON tuples are byte-comparable across drivers.
 */
type RawDeliveryRow = {
  event_id: number;
  schema_id: string;
  task_id: string;
  rpc_user_id: string | null;
  rpc_username: string;
  rpc_full_name: string | null;
  task_type: string | null;
  submitted_at: string;
  art_date: string;
  duration_seconds: number;
  attempt_number: number;
  team_owner: string | null;
  bu: string | null;
  track: string | null;
  activity: string | null;
};

/** Positional tuple persisted in `initiative_delivery_projection.events_json`. */
type DeliveryTuple = [
  number,
  string,
  string,
  string | null,
  string,
  string | null,
  string | null,
  string,
  string,
  number,
  number,
  string | null,
  string | null,
  string | null,
  string | null,
];

function deliveryTuple(row: RawDeliveryRow): DeliveryTuple {
  return [
    row.event_id,
    row.schema_id,
    row.task_id,
    row.rpc_user_id,
    row.rpc_username,
    row.rpc_full_name,
    row.task_type,
    row.submitted_at,
    row.art_date,
    row.duration_seconds,
    row.attempt_number,
    row.team_owner,
    row.bu,
    row.track,
    row.activity,
  ];
}

/** Records a touched `(schema_id, art_date)` partition; blank dates are ignored. */
export function addTouchedPartition(
  touched: Map<string, Set<string>>,
  schemaId: string,
  artDate: string | null | undefined,
): void {
  if (typeof artDate !== "string" || artDate.length === 0) return;
  const dates = touched.get(schemaId);
  if (dates) dates.add(artDate);
  else touched.set(schemaId, new Set([artDate]));
}

/** Deduplicated, non-empty art dates of one call — libsql's `dates` preamble. */
function normalizeDates(artDates: Array<string | null | undefined>): string[] {
  return [
    ...new Set(
      artDates.filter((date): date is string => typeof date === "string" && date.length > 0),
    ),
  ];
}

/**
 * PRE-IMAGE helper: reads the CURRENT `art_date` of every event in the batch
 * and records it as a touched partition, so a batch that moves deliveries
 * between days recomputes the UNION of old and new partitions after the write.
 * Mirrors initiatives.ts `capturePreviousPartitions`.
 */
export async function capturePreviousPartitionsDrizzle(
  events: ReadonlyArray<{ schemaId: string; eventId: number }>,
  touched: Map<string, Set<string>>,
): Promise<void> {
  const eventsBySchema = new Map<string, number[]>();
  for (const { schemaId, eventId } of events) {
    const ids = eventsBySchema.get(schemaId);
    if (ids) ids.push(eventId);
    else eventsBySchema.set(schemaId, [eventId]);
  }
  const db = getDrizzleDb();
  for (const [schemaId, eventIds] of eventsBySchema) {
    const rows = await db
      .select({ artDate: initiativeDeliveries.artDate })
      .from(initiativeDeliveries)
      .where(
        and(
          eq(initiativeDeliveries.schemaId, schemaId),
          inArray(initiativeDeliveries.eventId, eventIds),
        ),
      );
    for (const row of rows) addTouchedPartition(touched, schemaId, row.artDate);
  }
}

/**
 * Marks partitions dirty: `generation = generation + 1, dirty = 1`, upserted by
 * `(schema_id, art_date)`. Mirrors initiatives.ts `dirtyProjectionStatement`.
 * Runs inside the caller's transaction so the marker is atomic WITH the raw
 * write, exactly like the original's batch.
 */
export async function dirtyProjectionDrizzle(tx: DrizzleTx, schemaId: string, artDate: string): Promise<void> {
  await tx
    .insert(initiativeDeliveryProjectionDirty)
    .values({ schemaId, artDate, generation: 1, dirty: 1 })
    .onConflictDoUpdate({
      target: [
        initiativeDeliveryProjectionDirty.schemaId,
        initiativeDeliveryProjectionDirty.artDate,
      ],
      set: { generation: sql`${initiativeDeliveryProjectionDirty.generation} + 1`, dirty: 1 },
    });
}

async function readRawRows(schemaId: string, dates: readonly string[]): Promise<RawDeliveryRow[]> {
  const db = getDrizzleDb();
  const rows = await db.select().from(initiativeDeliveries).where(
    and(eq(initiativeDeliveries.schemaId, schemaId), inArray(initiativeDeliveries.artDate, [...dates])),
  ).orderBy(asc(initiativeDeliveries.submittedAt));
  return rows.map((row) =>
    normalizeRowTimestamps({
      event_id: Number(row.eventId),
      schema_id: row.schemaId,
      task_id: row.taskId,
      rpc_user_id: row.rpcUserId,
      rpc_username: row.rpcUsername,
      rpc_full_name: row.rpcFullName,
      task_type: row.taskType,
      submitted_at: row.submittedAt,
      art_date: row.artDate,
      duration_seconds: Number(row.durationSeconds),
      attempt_number: Number(row.attemptNumber),
      team_owner: row.teamOwner,
      bu: row.bu,
      track: row.track,
      activity: row.activity,
    }),
  );
}

/** Projection chunks for the refresh: grouped by (art_date, rpc_username), 256 events per row. */
function buildProjectionChunks(
  schemaId: string,
  raw: readonly RawDeliveryRow[],
): Array<typeof initiativeDeliveryProjection.$inferInsert> {
  const projectionGroups = new Map<string, RawDeliveryRow[]>();
  for (const row of raw) {
    const key = JSON.stringify([row.art_date, row.rpc_username]);
    const group = projectionGroups.get(key);
    if (group) group.push(row);
    else projectionGroups.set(key, [row]);
  }
  const chunks: Array<typeof initiativeDeliveryProjection.$inferInsert> = [];
  for (const group of projectionGroups.values()) {
    const [artDate, rpcUsername] = [group[0].art_date, group[0].rpc_username];
    group.sort((a, b) => Number(a.event_id) - Number(b.event_id));
    for (let offset = 0; offset < group.length; offset += 256) {
      const slice = group.slice(offset, offset + 256);
      chunks.push({
        artDate,
        schemaId,
        rpcUsername,
        chunkIndex: offset / 256,
        eventCount: slice.length,
        eventsJson: JSON.stringify(slice.map(deliveryTuple)),
      });
    }
  }
  return chunks;
}

/**
 * Per-initiative gap tolerance (085) with the platform backstop for an unknown
 * or pre-085 schema — the same rule as initiatives.ts
 * `getInitiativeToleranceSeconds`.
 */
export async function getInitiativeToleranceSecondsDrizzle(schemaId: string): Promise<number> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ tolerance: initiatives.maxGapToleranceSeconds })
    .from(initiatives)
    .where(eq(initiatives.schemaId, schemaId));
  const value = Number(rows[0]?.tolerance);
  return Number.isFinite(value) && value >= 1
    ? Math.trunc(value)
    : SUPABASE_MAX_GAP_TOLERANCE_SECONDS;
}

/**
 * Bulk RPC → person matching (the `preloadRpcMatches` of ./rpc-links, ported):
 * manual links first, then exact email, then the canonical full name, then the
 * canonical username.
 *
 * Exported (it was private to this maintenance) because the rpc-links facade now
 * routes `preloadRpcMatches` here — it was the missing Postgres half of that
 * repo, and two independent copies of a matching rule is exactly how they drift.
 */
export async function preloadRpcMatchesDrizzle(
  inputs: Array<{ rpcUsername: string; rpcFullName: string | null }>,
): Promise<Map<string, RpcMatch>> {
  const firstByKey = new Map<string, { rpcUsername: string; rpcFullName: string | null }>();
  for (const input of inputs) {
    const key = normalizeRpcUsername(input.rpcUsername);
    if (!firstByKey.has(key)) firstByKey.set(key, input);
  }
  const entries = [...firstByKey.entries()];
  const result = new Map<string, RpcMatch>();
  if (entries.length === 0) return result;

  // Nombres reales faltantes: caller may pass `rpcFullName: null` (baches and
  // exclusive times do), and without the real name the canonical fallback can
  // never match a person. libsql fills this from the deliveries index; without
  // it, `ext_leviceco` stays "unlinked" on Postgres and its canonical identity
  // splits from the sheet rows of the same person.
  const missingNames = entries.filter(([, input]) => !input.rpcFullName);
  if (missingNames.length > 0) {
    const lookupNames = [
      ...new Set(
        missingNames
          .flatMap(([key, input]) => [key, input.rpcUsername.trim()])
          .filter((name) => name.length > 0),
      ),
    ];
    const nameRows = await getDrizzleDb()
      .select({
        rpcUsername: initiativeDeliveries.rpcUsername,
        rpcFullName: sql<string | null>`max(${initiativeDeliveries.rpcFullName})`,
      })
      .from(initiativeDeliveries)
      .where(
        and(
          inArray(initiativeDeliveries.rpcUsername, lookupNames),
          isNotNull(initiativeDeliveries.rpcFullName),
        ),
      )
      .groupBy(initiativeDeliveries.rpcUsername);
    for (const row of nameRows) {
      const entry = firstByKey.get(normalizeRpcUsername(row.rpcUsername));
      if (entry && !entry.rpcFullName) entry.rpcFullName = row.rpcFullName;
    }
  }

  const db = getDrizzleDb();
  // (0) Manual links win: one IN for every normalized key.
  const manualByKey = await getRpcPersonLinksMapDrizzle(entries.map(([key]) => key));

  const emails = entries.map(([, input]) => rpcEmailOf(input.rpcUsername).toLowerCase());
  const peopleByEmailRows = await db
    .select({ id: people.id, googleEmail: people.googleEmail })
    .from(people)
    .where(inArray(sql`lower(${people.googleEmail})`, emails));
  const personByEmail = new Map<string, string>();
  for (const row of peopleByEmailRows) {
    const lowered = (row.googleEmail ?? "").toLowerCase();
    if (!personByEmail.has(lowered)) personByEmail.set(lowered, row.id);
  }

  const canonicals = new Set<string>();
  for (const [, input] of entries) {
    for (const candidate of [input.rpcFullName ?? "", input.rpcUsername]) {
      const canonical = normalizePersonName(candidate);
      if (canonical) canonicals.add(canonical);
    }
  }
  const personByCanonical = new Map<string, string>();
  if (canonicals.size > 0) {
    const list = [...canonicals];
    const rows = await db
      .select({ id: people.id, canonicalName: people.canonicalName })
      .from(people)
      .where(inArray(people.canonicalName, list));
    for (const row of rows) {
      if (!personByCanonical.has(row.canonicalName)) personByCanonical.set(row.canonicalName, row.id);
    }
  }

  for (const [key, input] of entries) {
    const email = rpcEmailOf(input.rpcUsername);
    const manualPersonId = manualByKey.get(key);
    if (manualPersonId) {
      result.set(key, { status: "matched", personId: manualPersonId, via: "manual", email });
      continue;
    }
    const personId = personByEmail.get(email.toLowerCase());
    if (personId) {
      result.set(key, { status: "matched", personId, via: "email", email });
      continue;
    }
    // Canonical fallback: full name first, dotted username after (same order as
    // matchRpcUser — validated heuristic, do not touch).
    let matched: RpcMatch = { status: "unlinked", personId: null, via: null, email };
    for (const candidate of [input.rpcFullName ?? "", input.rpcUsername]) {
      const canonical = normalizePersonName(candidate);
      if (!canonical) continue;
      const canonicalId = personByCanonical.get(canonical);
      if (canonicalId) {
        matched = { status: "matched", personId: canonicalId, via: "canonical", email };
        break;
      }
    }
    result.set(key, matched);
  }
  return result;
}

/**
 * Excess buckets of ONE schema (082, rework-batches F6.5): same raw-row load,
 * same pure engine as the sheet writer; the bucket anchors to the matched
 * person (`person:<id>`). No match means no bucket (the overview computes the
 * excess live anyway).
 *
 * `null` = "emit no statement at all", which is what the original returns on
 * both early exits: no raw rows at all, and a matching failure (best-effort —
 * it NEVER breaks the aggregate, and it never deletes buckets it could not
 * recompute). An empty ARRAY is different: the buckets for the refreshed dates
 * must be deleted, because there is no excess left to persist.
 */
async function buildSupabaseExcessBuckets(
  schemaId: string,
  raw: readonly RawDeliveryRow[],
): Promise<Array<typeof gapExcessBuckets.$inferInsert> | null> {
  if (raw.length === 0) return null;
  try {
    const usernames = new Map<string, { rpcUsername: string; rpcFullName: string | null }>();
    for (const row of raw) {
      const key = row.rpc_username.trim().toLowerCase();
      if (!usernames.has(key)) {
        usernames.set(key, { rpcUsername: row.rpc_username, rpcFullName: row.rpc_full_name });
      }
    }
    // The writer persists the buckets with the same base the overview/dialog/
    // justify of that schema read (085).
    const [matches, toleranceSeconds] = await Promise.all([
      preloadRpcMatchesDrizzle([...usernames.values()]),
      getInitiativeToleranceSecondsDrizzle(schemaId),
    ]);
    const computedAt = new Date().toISOString();
    return foldDeliveryExcessBuckets(
      [...raw],
      (normalizedUsername) => matches.get(normalizedUsername)?.personId ?? null,
      toleranceSeconds,
    ).map((bucket) => ({
      id: randomUUID(),
      scopeKey: bucket.scope_key,
      taskId: bucket.task_id,
      bucketDate: bucket.art_date,
      period: bucket.period,
      excessSeconds: Math.max(0, Math.trunc(bucket.excess_seconds)),
      capSeconds: EXCESS_CAP_SEC,
      computedAt,
    }));
  } catch (error) {
    console.warn(
      `[initiatives] ${schemaId}: buckets de exceso no mantenidos:`,
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}

/**
 * Recomputes the `initiative_delivery_daily`, `initiative_delivery_projection`,
 * `initiative_daily_gap_stats` and `gap_excess_buckets` partitions of ONE schema
 * for the given art dates — the single write-path maintenance primitive.
 *
 * RE-APPLIES the winner fold over each partition's RAW rows, never an
 * incremental arithmetic delta. One atomic transaction per call: delete the
 * affected partitions, then insert the freshly folded rows, so a concurrent
 * reader never sees a half-built partition. Partitions with no remaining raw
 * rows end up deleted (the DELETE runs, the INSERT inserts nothing).
 *
 * Idempotent: re-running with the same raw rows produces the same rows.
 */
export async function recomputeDeliveryDailyDrizzle(
  schemaId: string,
  artDates: Array<string | null | undefined>,
): Promise<void> {
  const dates = normalizeDates(artDates);
  if (dates.length === 0) return;
  const db = getDrizzleDb();

  // Capture generations BEFORE loading raw. A concurrent raw write bumps its
  // generation atomically; the guarded transaction below then aborts instead of
  // publishing a stale projection and falsely clearing dirty.
  const versionRows = await db
    .select({
      artDate: initiativeDeliveryProjectionDirty.artDate,
      generation: initiativeDeliveryProjectionDirty.generation,
    })
    .from(initiativeDeliveryProjectionDirty)
    .where(
      and(
        eq(initiativeDeliveryProjectionDirty.schemaId, schemaId),
        inArray(initiativeDeliveryProjectionDirty.artDate, dates),
      ),
    );
  const versionByDate = new Map(versionRows.map((row) => [row.artDate, Number(row.generation)]));

  const raw = await readRawRows(schemaId, dates);
  const aggregates = foldDeliveryDaily(raw);
  const gapStats = foldDeliveryGapStats(raw);
  const excessBuckets = await buildSupabaseExcessBuckets(schemaId, raw);
  const projectionChunks = buildProjectionChunks(schemaId, raw);
  const computedAt = new Date().toISOString();
  const excessTaskId = `supabase:${schemaId}`;

  await db.transaction(async (tx) => {
    // Generation guard: lock each marker row for the rest of the transaction and
    // verify it still carries the generation captured before the raw read.
    for (const date of dates) {
      const expected = versionByDate.get(date) ?? 0;
      const locked = await tx
        .select({ generation: initiativeDeliveryProjectionDirty.generation })
        .from(initiativeDeliveryProjectionDirty)
        .where(
          and(
            eq(initiativeDeliveryProjectionDirty.schemaId, schemaId),
            eq(initiativeDeliveryProjectionDirty.artDate, date),
          ),
        )
        .for("update");
      const current = locked[0] ? Number(locked[0].generation) : 0;
      if (current !== expected) {
        throw new Error(
          `[initiatives] ${schemaId} ${date}: la partición cambió durante el refresco (generation ${expected} -> ${current}); se aborta para no publicar una proyección vieja.`,
        );
      }
    }

    await tx
      .delete(initiativeDeliveryProjection)
      .where(
        and(
          eq(initiativeDeliveryProjection.schemaId, schemaId),
          inArray(initiativeDeliveryProjection.artDate, dates),
        ),
      );
    for (let i = 0; i < projectionChunks.length; i += 500) {
      await tx
        .insert(initiativeDeliveryProjection)
        .values(projectionChunks.slice(i, i + 500));
    }

    await tx
      .delete(initiativeDeliveryDaily)
      .where(
        and(
          eq(initiativeDeliveryDaily.schemaId, schemaId),
          inArray(initiativeDeliveryDaily.artDate, dates),
        ),
      );
    for (let i = 0; i < aggregates.length; i += 500) {
      await tx.insert(initiativeDeliveryDaily).values(
        aggregates.slice(i, i + 500).map((row) => ({
          artDate: row.art_date,
          schemaId: row.schema_id,
          rpcUsername: row.rpc_username,
          doneCount: row.done_count,
          retryCount: row.retry_count,
          sumDuration: row.sum_duration,
          rpcFullName: row.rpc_full_name,
          lastSubmittedAt: row.last_submitted_at,
          // 103/104: derived columns written by the libsql path too — the
          // folding pure layer already computes them, so omitting them here
          // left them at the schema defaults (NULL / 0) and diverged /analytics.
          firstStartAt: row.first_start_at,
          sumValidDuration: row.sum_valid_duration,
        })),
      );
    }

    await tx
      .delete(initiativeDailyGapStats)
      .where(
        and(
          eq(initiativeDailyGapStats.schemaId, schemaId),
          inArray(initiativeDailyGapStats.artDate, dates),
        ),
      );
    for (let i = 0; i < gapStats.length; i += 500) {
      await tx.insert(initiativeDailyGapStats).values(
        gapStats.slice(i, i + 500).map((row) => ({
          artDate: row.art_date,
          schemaId: row.schema_id,
          rpcUsername: row.rpc_username,
          bacheSeconds: row.bache_seconds,
          bacheCount: row.bache_count,
          computedAt,
        })),
      );
    }

    // 106: daily platform unions per (day, schema, user). DELETE the refreshed
    // dates + INSERT the fresh folds in the SAME transaction (libsql does this
    // in its batch). `foldDeliveryUserDayUnion` is a real UNION of intervals,
    // so a stale/removed delivery never survives the partition rewrite.
    const userDayUnions = foldDeliveryUserDayUnion(raw);
    await tx
      .delete(initiativeUserTimeDays)
      .where(
        and(
          eq(initiativeUserTimeDays.source, "supabase"),
          eq(initiativeUserTimeDays.scopeId, schemaId),
          inArray(initiativeUserTimeDays.artDate, dates),
        ),
      );
    for (let i = 0; i < userDayUnions.length; i += 500) {
      await tx.insert(initiativeUserTimeDays).values(
        userDayUnions.slice(i, i + 500).map((row) => ({
          artDate: row.artDate,
          source: row.source,
          scopeId: row.scopeId,
          userKey: row.userKey,
          unionSeconds: Math.max(0, Math.trunc(row.unionSeconds)),
          intervalsJson: row.intervalsJson,
          computedAt,
        })),
      );
    }

    // Excess buckets for `supabase:<schemaId>`: DELETE by (task_id, bucket_date)
    // + INSERT the fresh ones, so re-running never leaves a stale bucket behind.
    // Skipped entirely when the maintenance decided not to run (see above).
    if (excessBuckets) {
      await tx
        .delete(gapExcessBuckets)
        .where(
          and(
            eq(gapExcessBuckets.taskId, excessTaskId),
            inArray(gapExcessBuckets.bucketDate, dates),
          ),
        );
      for (let i = 0; i < excessBuckets.length; i += 500) {
        await tx
          .insert(gapExcessBuckets)
          .values(excessBuckets.slice(i, i + 500))
          .onConflictDoUpdate({
            target: [
              gapExcessBuckets.taskId,
              gapExcessBuckets.scopeKey,
              gapExcessBuckets.bucketDate,
              gapExcessBuckets.period,
            ],
            set: {
              excessSeconds: sql`excluded.excess_seconds`,
              capSeconds: sql`excluded.cap_seconds`,
              computedAt: sql`excluded.computed_at`,
            },
          });
      }
    }

    for (const date of dates) {
      await tx
        .update(initiativeDeliveryProjectionDirty)
        .set({ dirty: 0 })
        .where(
          and(
            eq(initiativeDeliveryProjectionDirty.schemaId, schemaId),
            eq(initiativeDeliveryProjectionDirty.artDate, date),
            eq(initiativeDeliveryProjectionDirty.generation, versionByDate.get(date) ?? 0),
          ),
        );
    }
  });
}

/**
 * Retry an interrupted raw-write → aggregate/projection refresh on the next sync.
 * Mirrors initiatives.ts `repairDirtyDeliveryProjection`.
 */
export async function repairDirtyDeliveryProjectionDrizzle(schemaId: string): Promise<void> {
  const db = getDrizzleDb();
  const dirty = await db
    .select({ artDate: initiativeDeliveryProjectionDirty.artDate })
    .from(initiativeDeliveryProjectionDirty)
    .where(
      and(
        eq(initiativeDeliveryProjectionDirty.schemaId, schemaId),
        eq(initiativeDeliveryProjectionDirty.dirty, 1),
      ),
    )
    .orderBy(asc(initiativeDeliveryProjectionDirty.artDate));
  if (dirty.length > 0) {
    await recomputeDeliveryDailyDrizzle(
      schemaId,
      dirty.map((row) => row.artDate),
    );
  }
}