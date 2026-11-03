/**
 * Initiatives repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/initiatives.ts: catalog (first-wins for
 * team_owner/bu/track) + deliveries idempotent by (schema_id, event_id).
 * art_date still derives from submitted_at with toArgDate at the edge, and
 * duration_seconds still parses with parseDurationSeconds.
 *
 * Delivery writes carry the PRE-IMAGE, the dirty marker and the aggregate
 * refresh exactly like the original (see
 * ./initiative-delivery-projection-drizzle): an upsert can MOVE a delivery's
 * art_date, so the CURRENT partition is read BEFORE the mutation and the union
 * of old and new partitions is recomputed afterwards — the aggregate must never
 * keep a delivery under its previous day.
 *
 * The libsql functions stay the live path — nothing here is called by production
 * code yet (see lib/db/driver.ts).
 */
import { and, asc, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import {
  initiativeDailyGapStats,
  initiativeDeliveries,
  initiativeDeliveryDaily,
  initiatives,
} from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import {
  addTouchedPartition,
  capturePreviousPartitionsDrizzle,
  dirtyProjectionDrizzle,
  recomputeDeliveryDailyDrizzle,
} from "./initiative-delivery-projection-drizzle";
import { SUPABASE_MAX_GAP_TOLERANCE_SECONDS } from "@/lib/domain/baches";
import { toArgDate } from "@/lib/domain/date";
import { parseDurationSeconds } from "@/lib/domain/seguimiento";
import {
  buildGapCoverageByUserDay,
  foldDeliveryGapStats,
  type DeliveryDailyRawRow,
} from "@/lib/domain/delivery-daily";
import type { InitiativeDailyGapStatsRow, InitiativeDeliveryDailyRow } from "../schema";
import type { DeliveryInput, DeliveryReadOptions, InitiativeInput } from "./initiatives";

export {
  compareDeliveriesBySubmittedAt,
  type DeliveryInput,
  type DeliveryReadOptions,
  type InitiativeInput,
} from "./initiatives";

type InitiativeRow = typeof initiatives.$inferSelect;
type DeliveryRow = typeof initiativeDeliveries.$inferSelect;

/** First-wins: inserts or only refreshes name/updated_at (never owner/bu/track). */
export async function upsertInitiativeDrizzle(input: InitiativeInput): Promise<void> {
  const db = getDrizzleDb();
  const now = new Date().toISOString();
  await db
    .insert(initiatives)
    .values({
      schemaId: input.schemaId,
      name: input.name,
      teamOwner: input.teamOwner ?? null,
      bu: input.bu ?? null,
      track: input.track ?? null,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: initiatives.schemaId,
      set: { name: input.name, updatedAt: now },
    });
}

/** `excluded.<col>` for a multi-row ON CONFLICT DO UPDATE. */
function excluded(column: { name: string }) {
  return sql`excluded.${sql.identifier(column.name)}`
}

function deliveryValues(input: DeliveryInput) {
  return {
    eventId: input.eventId,
    schemaId: input.schemaId,
    taskId: input.taskId,
    rpcUserId: input.rpcUserId ?? null,
    rpcUsername: input.rpcUsername,
    rpcFullName: input.rpcFullName ?? null,
    taskType: input.taskType ?? null,
    submittedAt: input.submittedAt,
    artDate: toArgDate(input.submittedAt),
    durationSeconds: parseDurationSeconds(input.durationSeconds),
    attemptNumber: input.attemptNumber ?? 1,
    teamOwner: input.teamOwner ?? null,
    bu: input.bu ?? null,
    track: input.track ?? null,
    activity: input.activity ?? null,
  };
}

/**
 * Idempotent upsert by (schema_id, event_id); art_date derives from submitted_at.
 *
 * PRE-IMAGE: an upsert can MOVE a delivery's art_date. `schema_id` is the
 * conflict target and never changes, so only the `(schema_id, art_date)`
 * partition can change. The CURRENT partition is read BEFORE the mutation and
 * both the old and the new partition are recomputed afterwards — the aggregate
 * must never keep the delivery under its previous day. Mirrors
 * initiatives.ts `upsertDelivery`: upsert + dirty markers in one transaction,
 * then `recomputeDeliveryDaily`.
 */
export async function upsertDeliveryDrizzle(input: DeliveryInput): Promise<void> {
  const db = getDrizzleDb();
  const values = deliveryValues(input);
  const previous = await db
    .select({ artDate: initiativeDeliveries.artDate })
    .from(initiativeDeliveries)
    .where(
      and(
        eq(initiativeDeliveries.schemaId, input.schemaId),
        eq(initiativeDeliveries.eventId, input.eventId),
      ),
    );
  const dates = [...new Set([previous[0]?.artDate, toArgDate(input.submittedAt)].filter(Boolean))];

  await db.transaction(async (tx) => {
    await tx
      .insert(initiativeDeliveries)
      .values(values)
      .onConflictDoUpdate({
        target: [initiativeDeliveries.schemaId, initiativeDeliveries.eventId],
        set: { ...values },
      });
    for (const date of dates) await dirtyProjectionDrizzle(tx, input.schemaId, date);
  });
  await recomputeDeliveryDailyDrizzle(input.schemaId, dates);
}

/**
 * Batch upsert in chunks of 500, same ON CONFLICT safety net per row.
 *
 * PRE-IMAGE: BEFORE each chunk, the current `art_date` of every event in it is
 * read, so a chunk that moves deliveries between days recomputes the UNION of
 * old and new partitions after the write. Mirrors initiatives.ts
 * `upsertDeliveriesBatch`.
 */
export async function upsertDeliveriesBatchDrizzle(inputs: DeliveryInput[]): Promise<void> {
  if (inputs.length === 0) return;
  const db = getDrizzleDb();
  const touched = new Map<string, Set<string>>();
  for (let i = 0; i < inputs.length; i += 500) {
    const slice = inputs.slice(i, i + 500);
    const chunkTouched = new Map<string, Set<string>>();
    await capturePreviousPartitionsDrizzle(slice, chunkTouched);
    for (const input of slice) addTouchedPartition(chunkTouched, input.schemaId, toArgDate(input.submittedAt));
    await db.transaction(async (tx) => {
      // ONE multi-row upsert per chunk instead of one INSERT per delivery.
      // 500 rows x ~15 columns stays far below Postgres' 65535 bind-parameter
      // limit, and the round trips drop from 500 to 1 on the hottest write path
      // (the platform sync). `excluded.<col>` reproduces exactly the previous
      // `set: { ...values }` semantics: the incoming row wins.
      await tx
        .insert(initiativeDeliveries)
        .values(slice.map(deliveryValues))
        .onConflictDoUpdate({
          target: [initiativeDeliveries.schemaId, initiativeDeliveries.eventId],
          set: {
            taskId: excluded(initiativeDeliveries.taskId),
            rpcUserId: excluded(initiativeDeliveries.rpcUserId),
            rpcUsername: excluded(initiativeDeliveries.rpcUsername),
            rpcFullName: excluded(initiativeDeliveries.rpcFullName),
            taskType: excluded(initiativeDeliveries.taskType),
            submittedAt: excluded(initiativeDeliveries.submittedAt),
            artDate: excluded(initiativeDeliveries.artDate),
            durationSeconds: excluded(initiativeDeliveries.durationSeconds),
            attemptNumber: excluded(initiativeDeliveries.attemptNumber),
            teamOwner: excluded(initiativeDeliveries.teamOwner),
            bu: excluded(initiativeDeliveries.bu),
            track: excluded(initiativeDeliveries.track),
            activity: excluded(initiativeDeliveries.activity),
          },
        });
      for (const [schemaId, dates] of chunkTouched) {
        for (const date of dates) await dirtyProjectionDrizzle(tx, schemaId, date);
      }
    });
    for (const [schemaId, dates] of chunkTouched) {
      for (const date of dates) addTouchedPartition(touched, schemaId, date);
    }
  }
  for (const [schemaId, artDates] of touched) {
    await recomputeDeliveryDailyDrizzle(schemaId, [...artDates]);
  }
}

function toInitiative(row: InitiativeRow): InitiativeRow {
  return normalizeRowTimestamps({
    ...row,
    // Pre-085 (or a SELECT without the column): defensive default = platform
    // constant; a NULL/invalid tolerance never travels to the domain. Mirrors
    // initiatives.ts `toInitiative`.
    maxGapToleranceSeconds: Number.isFinite(Number(row.maxGapToleranceSeconds))
      ? Number(row.maxGapToleranceSeconds)
      : SUPABASE_MAX_GAP_TOLERANCE_SECONDS,
    archivedAt: row.archivedAt ?? null,
  });
}

// The domain shape predates the seq marker, so it is omitted from returns
// (seq is an internal watermark, not part of the delivery).
function toDelivery(
  row: DeliveryRow & { initiativeName?: string | null },
): Omit<DeliveryRow, "seq"> & { initiativeName: string | null } {
  return normalizeRowTimestamps({
    eventId: Number(row.eventId),
    schemaId: row.schemaId,
    taskId: row.taskId,
    rpcUserId: row.rpcUserId,
    rpcUsername: row.rpcUsername,
    rpcFullName: row.rpcFullName,
    taskType: row.taskType,
    submittedAt: row.submittedAt,
    artDate: row.artDate,
    durationSeconds: Number(row.durationSeconds),
    attemptNumber: Number(row.attemptNumber),
    teamOwner: row.teamOwner,
    bu: row.bu,
    track: row.track,
    activity: row.activity,
    initiativeName: row.initiativeName ?? null,
  });
}

/**
 * Chronological order: the RPC mixes ISO formats that do not sort as
 * strings, so sorting runs in JS by ms (invalid legacy dates go last).
 */
function bySubmittedAt(
  a: { submittedAt: string },
  b: { submittedAt: string },
): number {
  const aMs = new Date(a.submittedAt).getTime();
  const bMs = new Date(b.submittedAt).getTime();
  const aFinite = Number.isFinite(aMs);
  const bFinite = Number.isFinite(bMs);
  if (!aFinite && !bFinite) return 0;
  if (!aFinite) return 1;
  if (!bFinite) return -1;
  return aMs - bMs;
}

/**
 * `includeArchived` decides whether deliveries of archived initiatives
 * (`initiatives.archived_at IS NOT NULL`) enter a LIVE-view read: false (the
 * default) keeps them out, true is the explicit history/deep-link of an
 * archived initiative. The per-schema scope (`listDeliveriesByRangeAndSchema`)
 * never applies the flag: an explicitly requested initiative always shows ITS
 * data. Mirrors initiatives.ts `readDeliveryProjection`.
 */
function liveViewFilter(options: DeliveryReadOptions) {
  return options.includeArchived === true ? undefined : isNull(initiatives.archivedAt);
}

/**
 * One day of ART deliveries (any initiative/user — the UI filters after).
 *
 * The read is served from the RAW `initiative_deliveries` rows, which stay
 * authoritative for this driver: identical rows to the materialized projection
 * the libsql read path prefers, without its dirty-partition bookkeeping.
 */
export async function listDeliveriesByDateDrizzle(
  artDate: string,
  options: DeliveryReadOptions = {},
): Promise<ReturnType<typeof toDelivery>[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ delivery: initiativeDeliveries, initiativeName: initiatives.name })
    .from(initiativeDeliveries)
    .leftJoin(initiatives, eq(initiatives.schemaId, initiativeDeliveries.schemaId))
    .where(and(eq(initiativeDeliveries.artDate, artDate), liveViewFilter(options)));
  return rows.map((row) => toDelivery({ ...row.delivery, initiativeName: row.initiativeName })).sort(bySubmittedAt);
}

/** One ART day for one initiative. */
export async function listDeliveriesByDateAndSchemaDrizzle(
  artDate: string,
  schemaId: string,
): Promise<ReturnType<typeof toDelivery>[]> {
  return listDeliveriesByRangeAndSchemaDrizzle(artDate, artDate, schemaId);
}

/** Closed ART range [desde, hasta] (any initiative/user). */
export async function listDeliveriesByRangeDrizzle(
  desde: string,
  hasta: string,
  options: DeliveryReadOptions = {},
): Promise<ReturnType<typeof toDelivery>[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ delivery: initiativeDeliveries, initiativeName: initiatives.name })
    .from(initiativeDeliveries)
    .leftJoin(initiatives, eq(initiatives.schemaId, initiativeDeliveries.schemaId))
    .where(
      and(
        sql`${initiativeDeliveries.artDate} >= ${desde}`,
        sql`${initiativeDeliveries.artDate} <= ${hasta}`,
        liveViewFilter(options),
      ),
    );
  return rows.map((row) => toDelivery({ ...row.delivery, initiativeName: row.initiativeName })).sort(bySubmittedAt);
}

/** Closed ART range [desde, hasta] for one initiative. */
export async function listDeliveriesByRangeAndSchemaDrizzle(
  desde: string,
  hasta: string,
  schemaId: string,
): Promise<ReturnType<typeof toDelivery>[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ delivery: initiativeDeliveries, initiativeName: initiatives.name })
    .from(initiativeDeliveries)
    .leftJoin(initiatives, eq(initiatives.schemaId, initiativeDeliveries.schemaId))
    .where(
      and(
        sql`${initiativeDeliveries.artDate} >= ${desde}`,
        sql`${initiativeDeliveries.artDate} <= ${hasta}`,
        eq(initiativeDeliveries.schemaId, schemaId),
      ),
    );
  return rows.map((row) => toDelivery({ ...row.delivery, initiativeName: row.initiativeName })).sort(bySubmittedAt);
}

/**
 * Range [desde, hasta] limited to a set of RPC usernames (supervisor baches
 * scope pushdown). Same base WHERE as `listDeliveriesByRange` (archived
 * excluded unless `includeArchived`) and the SAME final order as the libsql
 * read: pre-sort `(art_date, schema_id, event_id)` then a stable sort by
 * `submitted_at`. Mirrors initiatives.ts `listDeliveriesByRangeForUsernames`.
 */
export async function listDeliveriesByRangeForUsernamesDrizzle(
  desde: string,
  hasta: string,
  usernames: readonly string[],
  includeArchived = false,
): Promise<ReturnType<typeof toDelivery>[]> {
  const unique = [...new Set(usernames.map((u) => u.trim()).filter((u) => u.length > 0))];
  if (unique.length === 0) return [];
  const db = getDrizzleDb();
  const rows = await db
    .select({ delivery: initiativeDeliveries, initiativeName: initiatives.name })
    .from(initiativeDeliveries)
    .leftJoin(initiatives, eq(initiatives.schemaId, initiativeDeliveries.schemaId))
    .where(
      and(
        sql`${initiativeDeliveries.artDate} >= ${desde}`,
        sql`${initiativeDeliveries.artDate} <= ${hasta}`,
        inArray(initiativeDeliveries.rpcUsername, unique),
        liveViewFilter({ includeArchived }),
      ),
    );
  return rows
    .map((row) => toDelivery({ ...row.delivery, initiativeName: row.initiativeName }))
    .sort(
      (a, b) =>
        a.artDate.localeCompare(b.artDate) ||
        a.schemaId.localeCompare(b.schemaId) ||
        a.eventId - b.eventId,
    )
    .sort(bySubmittedAt);
}

/**
 * DISTINCT RPC usernames with deliveries in [desde, hasta] (with their
 * full_name for the canonical matcher). A LIGHT read meant to precompute
 * `preloadRpcMatches` once per range. The LEFT JOIN + `archived_at IS NULL`
 * keeps the libsql semantics: archived initiatives are dropped, orphan
 * deliveries (no initiative row) stay. Mirrors initiatives.ts
 * `listDeliveryActorUsernames`.
 */
export async function listDeliveryActorUsernamesDrizzle(
  desde: string,
  hasta: string,
): Promise<Array<{ rpcUsername: string; rpcFullName: string | null }>> {
  const db = getDrizzleDb();
  const rows = await db
    .selectDistinct({
      rpcUsername: initiativeDeliveries.rpcUsername,
      rpcFullName: initiativeDeliveries.rpcFullName,
    })
    .from(initiativeDeliveries)
    .leftJoin(initiatives, eq(initiatives.schemaId, initiativeDeliveries.schemaId))
    .where(
      and(
        sql`${initiativeDeliveries.artDate} >= ${desde}`,
        sql`${initiativeDeliveries.artDate} <= ${hasta}`,
        isNull(initiatives.archivedAt),
      ),
    )
    .orderBy(asc(initiativeDeliveries.rpcUsername));
  return rows.map((row) => ({ rpcUsername: row.rpcUsername, rpcFullName: row.rpcFullName }));
}

/** Initiatives with deliveries on one ART day, ordered by name (NOCASE). */
export async function listActiveInitiativeSchemasDrizzle(artDate: string): Promise<InitiativeRow[]> {
  const db = getDrizzleDb();
  const rows = await db
    .selectDistinct({ schema: initiatives })
    .from(initiatives)
    .innerJoin(
      initiativeDeliveries,
      and(
        eq(initiativeDeliveries.schemaId, initiatives.schemaId),
        eq(initiativeDeliveries.artDate, artDate),
      ),
    );
  // No SQL ORDER BY: Postgres rejects ORDER BY expressions that are not in
  // the SELECT DISTINCT list, so the NOCASE name order runs in JS (same rows).
  // localeCompare returns 0 on equal names — a `< ? -1 : 1` comparator never
  // does, which makes the order non-deterministic for equal-lowercase names.
  return rows
    .map((row) => toInitiative(row.schema))
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
}

export async function getInitiativeDrizzle(schemaId: string): Promise<InitiativeRow | undefined> {
  const db = getDrizzleDb();
  const rows = await db.select().from(initiatives).where(eq(initiatives.schemaId, schemaId));
  return rows[0] ? toInitiative(rows[0]) : undefined;
}

/** Every registered initiative (catalog), ordered by name. */
export async function listInitiativesDrizzle(): Promise<InitiativeRow[]> {
  const db = getDrizzleDb();
  const rows = await db.select().from(initiatives).orderBy(sql`lower(${initiatives.name})`);
  return rows.map(toInitiative);
}

/**
 * Deletes an initiative and its deliveries (test cleanup). Deliveries first (FK).
 *
 * PRE-IMAGE: the schema's existing partitions are read BEFORE the raw DELETE so
 * the aggregate rows for them are recomputed afterwards — being empty now, the
 * recompute removes them (no stale aggregate row survives a delete). Mirrors
 * initiatives.ts `deleteInitiative`.
 */
export async function deleteInitiativeDrizzle(schemaId: string): Promise<void> {
  const db = getDrizzleDb();
  const partitions = await db
    .selectDistinct({ artDate: initiativeDeliveries.artDate })
    .from(initiativeDeliveries)
    .where(eq(initiativeDeliveries.schemaId, schemaId));
  const dates = partitions.map((row) => row.artDate);
  await db.transaction(async (tx) => {
    await tx.delete(initiativeDeliveries).where(eq(initiativeDeliveries.schemaId, schemaId));
    for (const date of dates) await dirtyProjectionDrizzle(tx, schemaId, date);
  });
  await db.delete(initiatives).where(eq(initiatives.schemaId, schemaId));
  await recomputeDeliveryDailyDrizzle(schemaId, dates);
}

/**
 * Active initiatives of the catalog (archived_at IS NULL), ordered by name —
 * the source of the /seguimiento pills and of the sync (mirror of the active
 * tasks in `tasks`). Archived ones keep their history but are neither listed
 * nor synced. Mirrors initiatives.ts `listActiveInitiatives`.
 *
 * Postgres note: `ORDER BY name COLLATE NOCASE` is not valid here, so the
 * ordering runs on `lower(name)` — the same functional-index expression the
 * schema's catalog indexes use, so it is served by idx_initiatives_name rather
 * than sorting in memory.
 *
 * The libsql version wraps the read in a try/catch that degrades to
 * `listInitiatives()` for a pre-085 database missing the column. That branch is
 * deliberately NOT reproduced: on Postgres the 085 column is part of the schema
 * parity contract, so a missing `archived_at` means a genuinely broken/mismatched
 * schema, and silently listing archived initiatives as active would be worse than
 * failing loudly.
 */
export async function listActiveInitiativesDrizzle(): Promise<InitiativeRow[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(initiatives)
    .where(isNull(initiatives.archivedAt))
    .orderBy(sql`lower(${initiatives.name})`);
  return rows.map(toInitiative);
}

/**
 * Per-initiative gap tolerance (085) with the platform backstop for an unknown
 * or pre-085 schema — the same rule as initiatives.ts
 * `getInitiativeToleranceSeconds`.
 *
 * Re-exported (it was module-private) so the switched facade can route the read
 * here without duplicating the tolerance rule.
 */
export { getInitiativeToleranceSecondsDrizzle } from "./initiative-delivery-projection-drizzle";

/**
 * EVERY row of ONE initiative's daily aggregate (metrics T6.1, O3: full history
 * from aggregates, never a raw-row scan). Mirrors initiatives.ts
 * `listDeliveryDailyForSchema`.
 */
export async function listDeliveryDailyForSchemaDrizzle(
  schemaId: string,
): Promise<InitiativeDeliveryDailyRow[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ daily: initiativeDeliveryDaily, initiativeName: initiatives.name })
    .from(initiativeDeliveryDaily)
    .leftJoin(initiatives, eq(initiatives.schemaId, initiativeDeliveryDaily.schemaId))
    .where(eq(initiativeDeliveryDaily.schemaId, schemaId))
    .orderBy(asc(initiativeDeliveryDaily.artDate), asc(initiativeDeliveryDaily.rpcUsername));
  return rows.map((row) => toDeliveryDaily({ ...row.daily, initiativeName: row.initiativeName }));
}

type GapStatsRow = typeof initiativeDailyGapStats.$inferSelect;

function toInitiativeGapStats(row: GapStatsRow): InitiativeDailyGapStatsRow {
  return normalizeRowTimestamps({
    art_date: row.artDate,
    schema_id: row.schemaId,
    rpc_username: row.rpcUsername,
    bache_seconds: Number(row.bacheSeconds),
    bache_count: Number(row.bacheCount),
    computed_at: row.computedAt,
  });
}

/** Daily bache aggregate rows of ONE initiative (084, T6.1). */
export async function listInitiativeDailyGapStatsDrizzle(
  schemaId: string,
): Promise<InitiativeDailyGapStatsRow[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(initiativeDailyGapStats)
    .where(eq(initiativeDailyGapStats.schemaId, schemaId))
    .orderBy(asc(initiativeDailyGapStats.artDate), asc(initiativeDailyGapStats.rpcUsername));
  return rows.map(toInitiativeGapStats);
}

/**
 * Daily bache aggregate rows of EVERY initiative in the closed [desde, hasta]
 * range — the per-user view of /analytics filters by its own usernames.
 * Mirrors initiatives.ts `listInitiativeDailyGapStatsByRange`, including the
 * (art_date, schema_id, rpc_username) order.
 */
export async function listInitiativeDailyGapStatsByRangeDrizzle(
  desde: string,
  hasta: string,
): Promise<InitiativeDailyGapStatsRow[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(initiativeDailyGapStats)
    .where(
      and(
        gte(initiativeDailyGapStats.artDate, desde),
        lte(initiativeDailyGapStats.artDate, hasta),
      ),
    )
    .orderBy(
      asc(initiativeDailyGapStats.artDate),
      asc(initiativeDailyGapStats.schemaId),
      asc(initiativeDailyGapStats.rpcUsername),
    );
  return rows.map(toInitiativeGapStats);
}

/**
 * Tolerances of the WHOLE catalog in ONE query (schema_id → seconds): the
 * multi-initiative aggregation (`aggregateBachesOverview`) loads it once and
 * resolves per task without an N+1. Mirrors initiatives.ts
 * `listInitiativeToleranceSeconds`, including its rule that an unusable value is
 * left OUT of the map so the caller falls back to the platform constant.
 */
export async function listInitiativeToleranceSecondsDrizzle(): Promise<Map<string, number>> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ schemaId: initiatives.schemaId, tolerance: initiatives.maxGapToleranceSeconds })
    .from(initiatives);
  const out = new Map<string, number>();
  for (const row of rows) {
    const value = Number(row.tolerance);
    if (row.schemaId && Number.isFinite(value) && value >= 1) out.set(row.schemaId, Math.trunc(value));
  }
  return out;
}

type DeliveryDailyRow = typeof initiativeDeliveryDaily.$inferSelect & {
  initiativeName: string | null;
};

function toDeliveryDaily(row: DeliveryDailyRow): InitiativeDeliveryDailyRow {
  return normalizeRowTimestamps({
    art_date: row.artDate,
    schema_id: row.schemaId,
    rpc_username: row.rpcUsername,
    done_count: Number(row.doneCount),
    retry_count: Number(row.retryCount),
    sum_duration: Number(row.sumDuration),
    rpc_full_name: row.rpcFullName,
    last_submitted_at: row.lastSubmittedAt,
    first_start_at: row.firstStartAt ?? null,
    sum_valid_duration: Number(row.sumValidDuration ?? 0),
    initiative_name: row.initiativeName ?? null,
  });
}

/**
 * Aggregate read (migration 077): the per-`(art_date, schema_id, username)`
 * day totals for a closed range, optionally scoped to one initiative. This is
 * the `getInitiativeAnalytics` source of truth. LEFT JOINs the catalog for
 * `initiative_name` and keeps the deterministic (art_date, schema_id,
 * rpc_username) order so the read fold's first-wins identity is stable — the
 * order matters as much as the rows here. Mirrors initiatives.ts
 * `listDeliveryDailyByRange`.
 */
export async function listDeliveryDailyByRangeDrizzle(
  desde: string,
  hasta: string,
  schemaId?: string,
): Promise<InitiativeDeliveryDailyRow[]> {
  const db = getDrizzleDb();
  const filters = [
    sql`${initiativeDeliveryDaily.artDate} >= ${desde}`,
    sql`${initiativeDeliveryDaily.artDate} <= ${hasta}`,
  ];
  if (schemaId) filters.push(eq(initiativeDeliveryDaily.schemaId, schemaId));
  const rows = await db
    .select({ daily: initiativeDeliveryDaily, initiativeName: initiatives.name })
    .from(initiativeDeliveryDaily)
    .leftJoin(initiatives, eq(initiatives.schemaId, initiativeDeliveryDaily.schemaId))
    .where(and(...filters))
    .orderBy(
      asc(initiativeDeliveryDaily.artDate),
      asc(initiativeDeliveryDaily.schemaId),
      asc(initiativeDeliveryDaily.rpcUsername),
    );
  return rows.map((row) => toDeliveryDaily({ ...row.daily, initiativeName: row.initiativeName }));
}

/**
 * Edits the config of ONE platform initiative (085): max tolerance and/or the
 * reversible archive flag. `archivedAt` undefined leaves the flag alone;
 * a string archives with that ISO; null un-archives. Deliveries and aggregates
 * are untouched — the history is kept and the sync skips archived initiatives.
 * Mirrors initiatives.ts `updateInitiativeConfig`.
 *
 * WRITE, no arbitration needed: this is a single-row UPDATE on a PK
 * (`schema_id`) that writes caller-supplied ABSOLUTE values — there is no
 * read-modify-write of shared state and no MAX()+1 sequence, so two concurrent
 * edits are last-writer-wins exactly as they are on SQLite (where they are in
 * fact serialized). An empty patch performs no write and just re-reads, which is
 * what the libsql version does too.
 */
export async function updateInitiativeConfigDrizzle(
  schemaId: string,
  patch: { maxGapToleranceSeconds?: number; archivedAt?: string | null },
): Promise<InitiativeRow | undefined> {
  const db = getDrizzleDb();
  const set: { maxGapToleranceSeconds?: number; archivedAt?: string | null; updatedAt?: string } = {};
  if (patch.maxGapToleranceSeconds !== undefined) {
    set.maxGapToleranceSeconds = patch.maxGapToleranceSeconds;
  }
  if (patch.archivedAt !== undefined) {
    set.archivedAt = patch.archivedAt;
  }
  if (Object.keys(set).length > 0) {
    await db
      .update(initiatives)
      .set({ ...set, updatedAt: new Date().toISOString() })
      .where(eq(initiatives.schemaId, schemaId));
  }
  const rows = await db.select().from(initiatives).where(eq(initiatives.schemaId, schemaId));
  return rows[0] ? toInitiative(rows[0]) : undefined;
}

/**
 * Recomputes `initiative_daily_gap_stats` for a set of ART days ACROSS schemas
 * — the cross-schema twin of `initiatives.ts::recomputeInitiativeGapStatsForDates`.
 *
 * Why cross-schema: the coverage that decides a gap subtracts what the same
 * person did in the OTHER schemas that day, so a per-schema recompute would
 * count the same window twice. `buildGapCoverageByUserDay` folds all schemas
 * into one coverage per (day, user) and `foldDeliveryGapStats` then reports the
 * gap of each (day, schema, user) group — the same two pure steps as libsql.
 *
 * One transaction for the whole set: each day's partition is deleted and
 * re-inserted atomically, so a reader never sees a half-written day (libsql
 * does it day by day in a batch).
 */
export async function recomputeInitiativeGapStatsForDatesDrizzle(
  artDates: Array<string | null | undefined>,
): Promise<{ dates: number; rows: number; schemas: string[] }> {
  const dates = [
    ...new Set(artDates.filter((date): date is string => typeof date === "string" && date.length > 0)),
  ];
  if (dates.length === 0) return { dates: 0, rows: 0, schemas: [] };

  const db = getDrizzleDb();
  const rows = await db
    .select({
      artDate: initiativeDeliveries.artDate,
      schemaId: initiativeDeliveries.schemaId,
      rpcUsername: initiativeDeliveries.rpcUsername,
      taskId: initiativeDeliveries.taskId,
      rpcFullName: initiativeDeliveries.rpcFullName,
      submittedAt: initiativeDeliveries.submittedAt,
      durationSeconds: initiativeDeliveries.durationSeconds,
      attemptNumber: initiativeDeliveries.attemptNumber,
    })
    .from(initiativeDeliveries)
    .where(inArray(initiativeDeliveries.artDate, dates));

  // Same snake_case raw shape the pure fold expects (mirrors initiatives.ts).
  const raw: DeliveryDailyRawRow[] = rows.map((row) =>
    normalizeRowTimestamps({
      art_date: row.artDate,
      schema_id: row.schemaId,
      rpc_username: row.rpcUsername,
      task_id: row.taskId,
      rpc_full_name: row.rpcFullName,
      submitted_at: row.submittedAt,
      duration_seconds: Number(row.durationSeconds),
      attempt_number: Number(row.attemptNumber),
    }),
  );

  const coverage = buildGapCoverageByUserDay(raw);
  const schemas = [...new Set(raw.map((row) => row.schema_id))];
  const computedAt = new Date().toISOString();
  let written = 0;

  await db.transaction(async (tx) => {
    for (const date of dates) {
      const stats = foldDeliveryGapStats(
        raw.filter((row) => row.art_date === date),
        coverage,
      );
      await tx.delete(initiativeDailyGapStats).where(eq(initiativeDailyGapStats.artDate, date));
      if (stats.length > 0) {
        await tx.insert(initiativeDailyGapStats).values(
          stats.map((row) => ({
            artDate: row.art_date,
            schemaId: row.schema_id,
            rpcUsername: row.rpc_username,
            bacheSeconds: row.bache_seconds,
            bacheCount: row.bache_count,
            computedAt,
          })),
        );
      }
      written += stats.length;
    }
  });

  return { dates: dates.length, rows: written, schemas };
}
