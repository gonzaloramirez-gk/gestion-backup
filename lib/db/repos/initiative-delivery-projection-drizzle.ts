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
import { profiles } from "../auth-custom-schema";
import {
  gapExcessBuckets,
  initiativeDeliveryDaily,
  initiativeDeliveryProjection,
  initiativeUserTimeDays,
  initiatives,
  people,
} from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import { SUPABASE_MAX_GAP_TOLERANCE_SECONDS } from "@/lib/domain/baches";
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

export type { RawDeliveryRow } from "./platform-deliveries-drizzle";
import { readPlatformDeliveries, type RawDeliveryRow } from "./platform-deliveries-drizzle";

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

/** Deduplicated, non-empty art dates of one call — libsql's `dates` preamble. */
function normalizeDates(artDates: Array<string | null | undefined>): string[] {
  return [
    ...new Set(
      artDates.filter((date): date is string => typeof date === "string" && date.length > 0),
    ),
  ];
}

/**
 * Lee las entregas de los días pedidos desde la plataforma (RPC), sin tocar
 * ninguna tabla cruda. Devuelve la misma forma y el mismo orden
 * (`submitted_at` ascendente) que el SELECT anterior, así que los folds de
 * agregados no cambian.
 */
async function readRawRows(schemaId: string, dates: readonly string[]): Promise<RawDeliveryRow[]> {
  return readPlatformDeliveries(schemaId, dates);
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
        rpcUsername: initiativeDeliveryDaily.rpcUsername,
        rpcFullName: sql<string | null>`max(${initiativeDeliveryDaily.rpcFullName})`,
      })
      .from(initiativeDeliveryDaily)
      .where(
        and(
          inArray(initiativeDeliveryDaily.rpcUsername, lookupNames),
          isNotNull(initiativeDeliveryDaily.rpcFullName),
        ),
      )
      .groupBy(initiativeDeliveryDaily.rpcUsername);
    for (const row of nameRows) {
      const entry = firstByKey.get(normalizeRpcUsername(row.rpcUsername));
      if (entry && !entry.rpcFullName) entry.rpcFullName = row.rpcFullName;
    }
  }

  const db = getDrizzleDb();
  // (0) Manual links win: one IN for every normalized key.
  const manualByKey = await getRpcPersonLinksMapDrizzle(entries.map(([key]) => key));

  const emails = entries.map(([, input]) => rpcEmailOf(input.rpcUsername).toLowerCase());
  // Identidad unificada: el email canonico es profiles.email; google_email
  // sigue como fallback para los historicos sin profile.
  const peopleByEmailRows = await db
    .select({
      id: people.id,
      googleEmail: sql<string | null>`coalesce(${profiles.email}, ${people.googleEmail})`,
    })
    .from(people)
    .leftJoin(profiles, eq(people.profileId, profiles.id))
    .where(inArray(sql`lower(coalesce(${profiles.email}, ${people.googleEmail}))`, emails));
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
      // 0 = sin tope (desde 2026-11-19). Las filas viejas conservan 3600 y su
      // valor ya capado: el histórico no se reinterpreta.
      capSeconds: 0,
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
 * incremental arithmetic delta. One atomic transaction per call: upsert the
 * folded chunks (writing only the ones whose content changed) and delete the
 * orphans, so a concurrent reader never sees a half-built partition.
 * Partitions with no remaining raw rows end up deleted (no upsert, and the
 * orphan DELETE covers the whole scope).
 *
 * Idempotent: re-running with the same raw rows writes nothing.
 */
export async function recomputeDeliveryDailyDrizzle(
  schemaId: string,
  artDates: Array<string | null | undefined>,
): Promise<void> {
  const dates = normalizeDates(artDates);
  if (dates.length === 0) return;
  const raw = await readRawRows(schemaId, dates);
  await recomputeDeliveryDailyFromRowsDrizzle(schemaId, dates, raw);
}

/**
 * El MISMO fold, pero alimentado con filas que el caller YA tiene (el payload
 * de la RPC del sync). Evita una segunda lectura a la plataforma en el camino
 * de escritura; el resto del pipeline (agregados, proyección, baches) no cambia.
 */
export async function recomputeDeliveryDailyFromRowsDrizzle(
  schemaId: string,
  artDates: Array<string | null | undefined>,
  raw: RawDeliveryRow[],
): Promise<void> {
  const dates = normalizeDates(artDates);
  if (dates.length === 0) return;
  const db = getDrizzleDb();

  const aggregates = foldDeliveryDaily(raw);
  // Bache guardado = remanente `net − M` por tarea (modelo intra de planilla,
  // 2026-11-13): la tolerancia propia de la iniciativa viaja al fold.
  const toleranceSeconds = await getInitiativeToleranceSecondsDrizzle(schemaId);
  const gapStats = foldDeliveryGapStats(raw, undefined, () => toleranceSeconds);
  const excessBuckets = await buildSupabaseExcessBuckets(schemaId, raw);
  const projectionChunks = buildProjectionChunks(schemaId, raw);
  const computedAt = new Date().toISOString();
  const excessTaskId = `supabase:${schemaId}`;

  // El bache comparte el grano del diario (día, iniciativa, usuario): se guarda
  // en la MISMA fila en vez de una tabla paralela. Un write, cero joins.
  const gapsByKey = new Map(
    gapStats.map((row) => [
      `${row.art_date}\u0000${row.schema_id}\u0000${row.rpc_username}`,
      row,
    ]),
  );

  await db.transaction(async (tx) => {
    // Chunks: UPSERT condicional en vez de DELETE + INSERT. El fold re-emite
    // TODOS los chunks de la partición, pero en régimen —y sobre todo en el
    // primer tick tras un cold start— la mayoría son byte a byte iguales a lo
    // ya guardado. Borrarlos y reinsertarlos generaba ~43k inserts para 7k
    // filas vivas (~330 MB/día de JSON). Con `... WHERE events_json IS
    // DISTINCT FROM excluded.events_json` un chunk sin cambios no crea tupla
    // nueva ni escribe el JSON en WAL.
    const maxChunkByGroup = new Map<
      string,
      { artDate: string; rpcUsername: string; maxChunk: number }
    >();
    for (const chunk of projectionChunks) {
      const key = `${chunk.artDate}\u0000${chunk.rpcUsername}`;
      const previous = maxChunkByGroup.get(key);
      if (previous === undefined) {
        maxChunkByGroup.set(key, {
          artDate: chunk.artDate,
          rpcUsername: chunk.rpcUsername,
          maxChunk: chunk.chunkIndex,
        });
      } else if (chunk.chunkIndex > previous.maxChunk) {
        previous.maxChunk = chunk.chunkIndex;
      }
    }
    for (let i = 0; i < projectionChunks.length; i += 500) {
      await tx
        .insert(initiativeDeliveryProjection)
        .values(projectionChunks.slice(i, i + 500))
        .onConflictDoUpdate({
          target: [
            initiativeDeliveryProjection.artDate,
            initiativeDeliveryProjection.schemaId,
            initiativeDeliveryProjection.rpcUsername,
            initiativeDeliveryProjection.chunkIndex,
          ],
          set: {
            eventCount: sql`excluded.event_count`,
            eventsJson: sql`excluded.events_json`,
          },
          setWhere: sql`${initiativeDeliveryProjection.eventsJson} IS DISTINCT FROM excluded.events_json`,
        });
    }
    // Lo único que el upsert no puede limpiar: chunks huérfanos (un evento se
    // corrigió de día y el grupo achicó, o el grupo se quedó sin eventos). Se
    // comparan contra el máximo esperado por (día, usuario) en UNA pasada.
    const expectedChunks = JSON.stringify(
      [...maxChunkByGroup.values()].map(({ artDate, rpcUsername, maxChunk }) => ({
        art_date: artDate,
        rpc_username: rpcUsername,
        max_chunk: maxChunk,
      })),
    );
    await tx.delete(initiativeDeliveryProjection).where(
      and(
        eq(initiativeDeliveryProjection.schemaId, schemaId),
        inArray(initiativeDeliveryProjection.artDate, dates),
        sql`not exists (
          select 1
          from jsonb_to_recordset(${expectedChunks}::jsonb)
            as expected(art_date date, rpc_username text, max_chunk integer)
          where expected.art_date = ${initiativeDeliveryProjection.artDate}
            and expected.rpc_username = ${initiativeDeliveryProjection.rpcUsername}
            and ${initiativeDeliveryProjection.chunkIndex} <= expected.max_chunk
        )`,
      ),
    );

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
        aggregates.slice(i, i + 500).map((row) => {
          const gap = gapsByKey.get(
            `${row.art_date}\u0000${row.schema_id}\u0000${row.rpc_username}`,
          );
          return {
            artDate: row.art_date,
            schemaId: row.schema_id,
            rpcUsername: row.rpc_username,
            doneCount: row.done_count,
            retryCount: row.retry_count,
            sumDuration: row.sum_duration,
            rpcFullName: row.rpc_full_name,
            lastSubmittedAt: row.last_submitted_at,
            firstStartAt: row.first_start_at,
            sumValidDuration: row.sum_valid_duration,
            bacheSeconds: gap?.bache_seconds ?? 0,
            bacheCount: gap?.bache_count ?? 0,
            computedAt,
          };
        }),
      );
    }

    // 106: daily platform unions per (day, schema, user). DELETE the refreshed
    // dates + INSERT the fresh folds in the SAME transaction.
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
  });
}

/**
 * The dirty-partition marker no longer exists: the projection is recomputed
 * from the platform RPC for the days with new rows, so there is nothing to
 * repair on read. Kept as a no-op so the switched facade keeps its shape.
 */
export async function repairDirtyDeliveryProjectionDrizzle(_schemaId: string): Promise<void> {
  // intentionally empty
}

