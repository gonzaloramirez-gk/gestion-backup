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
import { and, eq, isNull, sql } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { initiativeDeliveries, initiatives } from "../drizzle-schema";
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
      for (const input of slice) {
        const values = deliveryValues(input);
        await tx
          .insert(initiativeDeliveries)
          .values(values)
          .onConflictDoUpdate({
            target: [initiativeDeliveries.schemaId, initiativeDeliveries.eventId],
            set: { ...values },
          });
      }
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
