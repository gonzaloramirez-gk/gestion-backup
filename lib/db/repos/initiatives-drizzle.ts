/**
 * Initiatives repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/initiatives.ts: catalog (first-wins for
 * team_owner/bu/track) + deliveries idempotent by (schema_id, event_id).
 * art_date still derives from submitted_at with toArgDate at the edge, and
 * duration_seconds still parses with parseDurationSeconds. Batch upserts run
 * in chunks of 500 (sequential statements — no libsql client.batch). The
 * libsql functions stay the live path — nothing here is called by production
 * code yet (see lib/db/driver.ts).
 */
import { and, eq, sql } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { initiativeDeliveries, initiatives } from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import { toArgDate } from "@/lib/domain/date";
import { parseDurationSeconds } from "@/lib/domain/seguimiento";
import type { DeliveryInput, InitiativeInput } from "./initiatives";

export {
  compareDeliveriesBySubmittedAt,
  type DeliveryInput,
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

/** Idempotent upsert by (schema_id, event_id); art_date derives from submitted_at. */
export async function upsertDeliveryDrizzle(input: DeliveryInput): Promise<void> {
  const db = getDrizzleDb();
  const values = deliveryValues(input);
  await db
    .insert(initiativeDeliveries)
    .values(values)
    .onConflictDoUpdate({
      target: [initiativeDeliveries.schemaId, initiativeDeliveries.eventId],
      set: { ...values },
    });
}

/** Batch upsert in chunks of 500, same ON CONFLICT safety net per row. */
export async function upsertDeliveriesBatchDrizzle(inputs: DeliveryInput[]): Promise<void> {
  if (inputs.length === 0) return;
  for (let i = 0; i < inputs.length; i += 500) {
    for (const input of inputs.slice(i, i + 500)) {
      await upsertDeliveryDrizzle(input);
    }
  }
}

function toInitiative(row: InitiativeRow): InitiativeRow {
  return normalizeRowTimestamps({ ...row });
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

/** One day of ART deliveries (any initiative/user — the UI filters after). */
export async function listDeliveriesByDateDrizzle(artDate: string): Promise<ReturnType<typeof toDelivery>[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ delivery: initiativeDeliveries, initiativeName: initiatives.name })
    .from(initiativeDeliveries)
    .leftJoin(initiatives, eq(initiatives.schemaId, initiativeDeliveries.schemaId))
    .where(eq(initiativeDeliveries.artDate, artDate));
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
): Promise<ReturnType<typeof toDelivery>[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ delivery: initiativeDeliveries, initiativeName: initiatives.name })
    .from(initiativeDeliveries)
    .leftJoin(initiatives, eq(initiatives.schemaId, initiativeDeliveries.schemaId))
    .where(and(sql`${initiativeDeliveries.artDate} >= ${desde}`, sql`${initiativeDeliveries.artDate} <= ${hasta}`));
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

/** Deletes an initiative and its deliveries (test cleanup). Deliveries first (FK). */
export async function deleteInitiativeDrizzle(schemaId: string): Promise<void> {
  const db = getDrizzleDb();
  await db.delete(initiativeDeliveries).where(eq(initiativeDeliveries.schemaId, schemaId));
  await db.delete(initiatives).where(eq(initiatives.schemaId, schemaId));
}
