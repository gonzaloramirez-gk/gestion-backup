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
  initiativeDeliveryDaily,
  initiativeDeliveryProjection,
  initiatives,
} from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import {
  recomputeDeliveryDailyDrizzle,
  recomputeDeliveryDailyFromRowsDrizzle,
  type RawDeliveryRow,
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

/**
 * Shape of a delivery that the domain consumes. Ya no hay tabla cruda: la fila
 * se arma en memoria desde la proyección o desde la RPC, pero el contrato con
 * el resto del pipeline (mismos campos, mismo `seq` interno) no cambia.
 */
type DeliveryRow = {
  seq: number;
  eventId: number;
  schemaId: string;
  taskId: string;
  rpcUserId: string | null;
  rpcUsername: string;
  rpcFullName: string | null;
  taskType: string | null;
  submittedAt: string;
  artDate: string;
  durationSeconds: number;
  attemptNumber: number;
  teamOwner: string | null;
  bu: string | null;
  track: string | null;
  activity: string | null;
};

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

/**
 * Idempotent recompute by (schema_id, event_id); art_date derives from submitted_at.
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
  await upsertDeliveriesBatchDrizzle([input]);
}

/**
 * Recalcula los agregados (diario, proyección, baches y métricas) a partir de
 * las filas que el caller YA tiene. NO guarda el crudo: `initiative_deliveries`
 * ya no existe. El fold es el mismo de siempre, así que los valores no cambian.
 *
 * El `art_date` de cada fila define qué particiones se recalculan. Si una fila
 * se movió de día (completed_at corregido), su día viejo queda en la ventana de
 * sync (ayer+hoy) y se recalcula igual; en un full walk se recorre todo.
 */
export async function upsertDeliveriesBatchDrizzle(inputs: DeliveryInput[]): Promise<void> {
  if (inputs.length === 0) return;
  const bySchema = new Map<string, RawDeliveryRow[]>();
  for (const input of inputs) {
    const row = inputToRawRow(input);
    const list = bySchema.get(input.schemaId) ?? [];
    list.push(row);
    bySchema.set(input.schemaId, list);
  }
  for (const [schemaId, rows] of bySchema) {
    const dates = [...new Set(rows.map((row) => row.art_date))];
    await recomputeDeliveryDailyFromRowsDrizzle(schemaId, dates, rows);
  }
}

function inputToRawRow(input: DeliveryInput): RawDeliveryRow {
  return {
    event_id: input.eventId,
    schema_id: input.schemaId,
    task_id: input.taskId,
    rpc_user_id: input.rpcUserId ?? null,
    rpc_username: input.rpcUsername,
    rpc_full_name: input.rpcFullName ?? null,
    task_type: input.taskType ?? null,
    submitted_at: input.submittedAt,
    art_date: toArgDate(input.submittedAt),
    duration_seconds: parseDurationSeconds(input.durationSeconds),
    attempt_number: input.attemptNumber ?? 1,
    team_owner: input.teamOwner ?? null,
    bu: input.bu ?? null,
    track: input.track ?? null,
    activity: input.activity ?? null,
  };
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

/** Tuple persisted in `initiative_delivery_projection.events_json` (15 fields). */
type ProjectionTuple = [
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

function fromProjectionTuple(
  tuple: ProjectionTuple,
  initiativeName: string | null,
): ReturnType<typeof toDelivery> {
  return toDelivery({
    seq: 0,
    eventId: tuple[0],
    schemaId: tuple[1],
    taskId: tuple[2],
    rpcUserId: tuple[3],
    rpcUsername: tuple[4],
    rpcFullName: tuple[5],
    taskType: tuple[6],
    submittedAt: tuple[7],
    artDate: tuple[8],
    durationSeconds: tuple[9],
    attemptNumber: tuple[10],
    teamOwner: tuple[11],
    bu: tuple[12],
    track: tuple[13],
    activity: tuple[14],
    initiativeName,
  });
}

/**
 * Lee las entregas desde la PROYECCIÓN materializada (la misma que usa el
 * camino libsql), no desde el crudo. Como el crudo ya no existe, una partición
 * marcada `dirty` se recalcula primero leyendo la RPC; después se lee la
 * proyección. Mismo resultado que el SELECT anterior sobre la tabla, con el
 * mismo orden final (`art_date, schema_id, event_id` y luego `submitted_at`).
 */
async function readDeliveryProjectionDrizzle(
  desde: string,
  hasta: string,
  schemaId?: string,
  includeArchived = false,
): Promise<ReturnType<typeof toDelivery>[]> {
  const db = getDrizzleDb();

  const rows = await db
    .select({
      eventsJson: initiativeDeliveryProjection.eventsJson,
      initiativeName: initiatives.name,
    })
    .from(initiativeDeliveryProjection)
    .leftJoin(initiatives, eq(initiatives.schemaId, initiativeDeliveryProjection.schemaId))
    .where(
      and(
        gte(initiativeDeliveryProjection.artDate, desde),
        lte(initiativeDeliveryProjection.artDate, hasta),
        schemaId ? eq(initiativeDeliveryProjection.schemaId, schemaId) : undefined,
        includeArchived || schemaId ? undefined : isNull(initiatives.archivedAt),
      ),
    );

  const deliveries = rows.flatMap((row) => {
    const parsed = JSON.parse(row.eventsJson) as ProjectionTuple | ProjectionTuple[];
    const events = (Array.isArray(parsed) ? parsed : [parsed]) as ProjectionTuple[];
    return events.map((tuple) => fromProjectionTuple(tuple, row.initiativeName));
  });
  deliveries.sort(
    (a, b) =>
      a.artDate.localeCompare(b.artDate) ||
      a.schemaId.localeCompare(b.schemaId) ||
      a.eventId - b.eventId,
  );
  return deliveries.sort(bySubmittedAt);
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
  return readDeliveryProjectionDrizzle(artDate, artDate, undefined, options.includeArchived === true);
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
  return readDeliveryProjectionDrizzle(desde, hasta, undefined, options.includeArchived === true);
}

/** Closed ART range [desde, hasta] for one initiative. */
export async function listDeliveriesByRangeAndSchemaDrizzle(
  desde: string,
  hasta: string,
  schemaId: string,
): Promise<ReturnType<typeof toDelivery>[]> {
  return readDeliveryProjectionDrizzle(desde, hasta, schemaId);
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
  const allowed = new Set(unique);
  const rows = await readDeliveryProjectionDrizzle(desde, hasta, undefined, includeArchived);
  return rows.filter((row) => allowed.has(row.rpcUsername));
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
      rpcUsername: initiativeDeliveryDaily.rpcUsername,
      rpcFullName: initiativeDeliveryDaily.rpcFullName,
    })
    .from(initiativeDeliveryDaily)
    .leftJoin(initiatives, eq(initiatives.schemaId, initiativeDeliveryDaily.schemaId))
    .where(
      and(
        gte(initiativeDeliveryDaily.artDate, desde),
        lte(initiativeDeliveryDaily.artDate, hasta),
        isNull(initiatives.archivedAt),
      ),
    )
    .orderBy(asc(initiativeDeliveryDaily.rpcUsername));
  return rows.map((row) => ({ rpcUsername: row.rpcUsername, rpcFullName: row.rpcFullName }));
}

/** Initiatives with deliveries on one ART day, ordered by name (NOCASE). */
export async function listActiveInitiativeSchemasDrizzle(artDate: string): Promise<InitiativeRow[]> {
  const db = getDrizzleDb();
  const rows = await db
    .selectDistinct({ schema: initiatives })
    .from(initiatives)
    .innerJoin(
      initiativeDeliveryDaily,
      and(
        eq(initiativeDeliveryDaily.schemaId, initiatives.schemaId),
        eq(initiativeDeliveryDaily.artDate, artDate),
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
 * Elimina una iniciativa y sus derivados (limpieza de tests). No hay crudo que
 * borrar: se eliminan los agregados y la proyección de ese schema, y después la
 * fila del catálogo. Mismo resultado observable que antes.
 */
export async function deleteInitiativeDrizzle(schemaId: string): Promise<void> {
  const db = getDrizzleDb();
  await db.transaction(async (tx) => {
    await tx
      .delete(initiativeDeliveryProjection)
      .where(eq(initiativeDeliveryProjection.schemaId, schemaId));
    await tx.delete(initiativeDeliveryDaily).where(eq(initiativeDeliveryDaily.schemaId, schemaId));
  });
  await db.delete(initiatives).where(eq(initiatives.schemaId, schemaId));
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

type GapStatsSource = {
  artDate: string;
  schemaId: string;
  rpcUsername: string;
  bacheSeconds: number;
  bacheCount: number;
  computedAt: string;
};

function toInitiativeGapStats(row: GapStatsSource): InitiativeDailyGapStatsRow {
  return normalizeRowTimestamps({
    art_date: row.artDate,
    schema_id: row.schemaId,
    rpc_username: row.rpcUsername,
    bache_seconds: Number(row.bacheSeconds),
    bache_count: Number(row.bacheCount),
    computed_at: row.computedAt,
  });
}

/** Daily bache aggregate rows of ONE initiative (084, merged into the daily row). */
export async function listInitiativeDailyGapStatsDrizzle(
  schemaId: string,
): Promise<InitiativeDailyGapStatsRow[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({
      artDate: initiativeDeliveryDaily.artDate,
      schemaId: initiativeDeliveryDaily.schemaId,
      rpcUsername: initiativeDeliveryDaily.rpcUsername,
      bacheSeconds: initiativeDeliveryDaily.bacheSeconds,
      bacheCount: initiativeDeliveryDaily.bacheCount,
      computedAt: initiativeDeliveryDaily.computedAt,
    })
    .from(initiativeDeliveryDaily)
    .where(eq(initiativeDeliveryDaily.schemaId, schemaId))
    .orderBy(asc(initiativeDeliveryDaily.artDate), asc(initiativeDeliveryDaily.rpcUsername));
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
    .select({
      artDate: initiativeDeliveryDaily.artDate,
      schemaId: initiativeDeliveryDaily.schemaId,
      rpcUsername: initiativeDeliveryDaily.rpcUsername,
      bacheSeconds: initiativeDeliveryDaily.bacheSeconds,
      bacheCount: initiativeDeliveryDaily.bacheCount,
      computedAt: initiativeDeliveryDaily.computedAt,
    })
    .from(initiativeDeliveryDaily)
    .where(
      and(
        gte(initiativeDeliveryDaily.artDate, desde),
        lte(initiativeDeliveryDaily.artDate, hasta),
      ),
    )
    .orderBy(
      asc(initiativeDeliveryDaily.artDate),
      asc(initiativeDeliveryDaily.schemaId),
      asc(initiativeDeliveryDaily.rpcUsername),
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
  patch: { name?: string; maxGapToleranceSeconds?: number; archivedAt?: string | null },
): Promise<InitiativeRow | undefined> {
  const db = getDrizzleDb();
  const set: {
    name?: string;
    maxGapToleranceSeconds?: number;
    archivedAt?: string | null;
    updatedAt?: string;
  } = {};
  if (patch.name !== undefined) {
    set.name = patch.name;
  }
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
  // Sin tabla cruda: la cobertura cross-iniciativa se calcula desde la
  // PROYECCIÓN (misma data, ya refrescada por el sync para estos días).
  const projected = await db
    .select({ eventsJson: initiativeDeliveryProjection.eventsJson })
    .from(initiativeDeliveryProjection)
    .where(inArray(initiativeDeliveryProjection.artDate, dates));

  // Same snake_case raw shape the pure fold expects (mirrors initiatives.ts).
  const raw: DeliveryDailyRawRow[] = projected.flatMap((row) => {
    const parsed = JSON.parse(row.eventsJson) as ProjectionTuple | ProjectionTuple[];
    const tuples = (Array.isArray(parsed) ? parsed : [parsed]) as ProjectionTuple[];
    return tuples.map((tuple) =>
      normalizeRowTimestamps({
        art_date: tuple[8],
        schema_id: tuple[1],
        rpc_username: tuple[4],
        task_id: tuple[2],
        rpc_full_name: tuple[5],
        submitted_at: tuple[7],
        duration_seconds: Number(tuple[9]),
        attempt_number: Number(tuple[10]),
      }),
    );
  });

  const coverage = buildGapCoverageByUserDay(raw);
  const schemas = [...new Set(raw.map((row) => row.schema_id))];
  const computedAt = new Date().toISOString();
  let written = 0;
  // Tolerancia intra por iniciativa (085): el bache guardado es el remanente
  // `net − M` de cada tarea, no la tarea entera. Un schema sin fila usa el
  // backstop de plataforma, igual que `getInitiativeToleranceSeconds`.
  const toleranceBySchema = await listInitiativeToleranceSecondsDrizzle();

  await db.transaction(async (tx) => {
    for (const date of dates) {
      const stats = foldDeliveryGapStats(
        raw.filter((row) => row.art_date === date),
        coverage,
        (schemaId) => toleranceBySchema.get(schemaId) ?? SUPABASE_MAX_GAP_TOLERANCE_SECONDS,
      );
      // El bache vive en la MISMA fila del diario (mismo grano): se actualiza
      // en lugar de borrar/insertar una tabla paralela.
      for (const row of stats) {
        await tx
          .update(initiativeDeliveryDaily)
          .set({
            bacheSeconds: row.bache_seconds,
            bacheCount: row.bache_count,
            computedAt,
          })
          .where(
            and(
              eq(initiativeDeliveryDaily.artDate, row.art_date),
              eq(initiativeDeliveryDaily.schemaId, row.schema_id),
              eq(initiativeDeliveryDaily.rpcUsername, row.rpc_username),
            ),
          );
      }
      written += stats.length;
    }
  });

  return { dates: dates.length, rows: written, schemas };
}
