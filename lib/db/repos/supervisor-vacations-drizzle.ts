/**
 * Supervisor vacation requests repository — Drizzle (Supabase Postgres)
 * parallel.
 *
 * One-to-one mirror of lib/db/repos/supervisor-vacations.ts: a SEPARATE
 * domain from member vacations (supervisor collision cell is GLOBAL, PM-only
 * approval, no rejection state), same VR-5 own-vs-other conflict diagnosis.
 * Conflict classes are imported from ./vacations (same instanceof as the
 * original, which re-exports them). The libsql functions stay the live path —
 * nothing here is called by production code yet (see lib/db/driver.ts).
 *
 * The race guard is the SAME mechanism as the member-vacations port and for the
 * same reasons (see that file for the full argument): a transaction-scoped
 * `pg_advisory_xact_lock` taken before the overlap read and held across the
 * writes, so POSTGRES — not process-local state — arbitrates the invariant.
 * Copying the original's `INSERT ... SELECT ... WHERE NOT EXISTS` would NOT be
 * equivalent (SQLite's writer serialization is what made it atomic), and the
 * in-process mutex it replaced could not enforce a cross-process invariant.
 *
 * The key is a CONSTANT here, not the cell: the supervisor supercell is global
 * (supervisors block each other regardless of their own cell), so one key is
 * the only granularity that matches the rule. Supervisor vacation writes are
 * rare enough that a domain-wide lock costs nothing.
 */
import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, inArray, ne, sql, type SQL } from "drizzle-orm";

import { getDrizzleDb, type DrizzleDb } from "../drizzle";
import {
  vacationSupervisorBlocks,
  vacationSupervisorConfig,
  vacationSupervisorRequests,
} from "../drizzle-schema";
import type { SupervisorVacationStatus } from "../schema";
import type {
  NewSupervisorVacationRequest,
  SupervisorVacationBlock,
  SupervisorVacationConfig,
  SupervisorVacationRequest,
} from "./supervisor-vacations";
import { VacationConflictError, VacationOwnConflictError } from "./vacations";
import { normalizeRowTimestamps } from "./normalize-row";

export { VacationConflictError, VacationOwnConflictError } from "./vacations";
export type {
  NewSupervisorVacationRequest,
  SupervisorVacationBlock,
  SupervisorVacationConfig,
  SupervisorVacationRequest,
} from "./supervisor-vacations";

// ---------------------------------------------------------------------------
// DB-arbitrated VR-5 guard (transaction-scoped advisory lock)
// ---------------------------------------------------------------------------

/** The Drizzle transaction handle, inferred from the shared client. */
type DrizzleTx = Parameters<Parameters<ReturnType<typeof getDrizzleDb>["transaction"]>[0]>[0];

/** Anything a read helper can run on: the pooled client or an open transaction. */
type DrizzleExecutor = DrizzleDb | DrizzleTx;

/**
 * The one lock key of the global supervisor supercell. Its own seed keeps it
 * disjoint from the member-vacations key (different module, different seed):
 * a hash collision between the two would only make them serialize against each
 * other, never let both in.
 */
const SUPERVISOR_CELL_LOCK_SEED = 8202;
const SUPERVISOR_CELL_LOCK_KEY = "vacations:supervisors";

/**
 * Takes the supercell's VR-5 lock. Valid only inside a transaction: the lock
 * is released by COMMIT or ROLLBACK, never by an application-level statement.
 */
async function lockCellWrites(executor: DrizzleExecutor): Promise<void> {
  await executor.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${SUPERVISOR_CELL_LOCK_KEY}, ${SUPERVISOR_CELL_LOCK_SEED}))`,
  );
}

type HeaderRow = typeof vacationSupervisorRequests.$inferSelect;
type BlockRow = typeof vacationSupervisorBlocks.$inferSelect;

function toHeader(row: HeaderRow): SupervisorVacationRequest {
  return normalizeRowTimestamps({
    id: row.id,
    userId: row.userId,
    celula: row.celula,
    status: row.status as SupervisorVacationStatus,
    cancelledAt: row.cancelledAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    blocks: [],
  });
}

function groupRows(headers: HeaderRow[], blocks: BlockRow[]): SupervisorVacationRequest[] {
  const byId = new Map<string, SupervisorVacationRequest>();
  for (const header of headers) {
    if (!byId.has(header.id)) byId.set(header.id, toHeader(header));
  }
  for (const block of blocks) {
    const request = byId.get(block.requestId);
    if (request) {
      request.blocks.push({
        startDate: block.startDate,
        endDate: block.endDate,
        exclEnd: block.exclEnd ?? undefined,
      });
    }
  }
  for (const request of byId.values()) {
    request.blocks.sort((a, b) => a.startDate.localeCompare(b.startDate));
  }
  return [...byId.values()];
}

async function readRequests(ids: string[]): Promise<SupervisorVacationRequest[]> {
  if (ids.length === 0) return [];
  const db = getDrizzleDb();
  const headers = await db
    .select()
    .from(vacationSupervisorRequests)
    .where(inArray(vacationSupervisorRequests.id, ids));
  const blocks = await db
    .select()
    .from(vacationSupervisorBlocks)
    .where(inArray(vacationSupervisorBlocks.requestId, ids));
  return groupRows(headers, blocks);
}

async function readRequest(requestId: string): Promise<SupervisorVacationRequest | undefined> {
  return (await readRequests([requestId]))[0];
}

/** Active (status != cancelled) blocks of the GLOBAL supervisor cell. */
async function activeBlocks(
  executor: DrizzleExecutor,
  excludeRequestId?: string,
): Promise<Array<{ requestId: string; userId: string; startDate: string; exclEnd: string }>> {
  const conditions = [ne(vacationSupervisorRequests.status, "cancelled")];
  if (excludeRequestId) conditions.push(ne(vacationSupervisorRequests.id, excludeRequestId));
  const rows = await executor
    .select({
      requestId: vacationSupervisorBlocks.requestId,
      userId: vacationSupervisorRequests.userId,
      startDate: vacationSupervisorBlocks.startDate,
      endDate: vacationSupervisorBlocks.endDate,
      exclEnd: vacationSupervisorBlocks.exclEnd,
    })
    .from(vacationSupervisorBlocks)
    .innerJoin(
      vacationSupervisorRequests,
      eq(vacationSupervisorRequests.id, vacationSupervisorBlocks.requestId),
    )
    .where(and(...conditions));
  return rows.map((row) => ({
    requestId: row.requestId,
    userId: row.userId,
    startDate: row.startDate,
    exclEnd: row.exclEnd ?? row.endDate,
  }));
}

async function findOverlap(
  executor: DrizzleExecutor,
  blocks: SupervisorVacationBlock[],
): Promise<{ userId: string } | undefined> {
  const active = await activeBlocks(executor);
  for (const block of blocks) {
    const newStart = block.startDate;
    const newEnd = block.exclEnd ?? block.endDate;
    const hit = active.find((row) => row.startDate <= newEnd && row.exclEnd >= newStart);
    if (hit) return { userId: hit.userId };
  }
  return undefined;
}

/**
 * Inserts a request ONLY when no day of any block overlaps an ACTIVE request
 * of ANY supervisor (global supercell). Throws VacationOwnConflictError /
 * VacationConflictError when it loses the race.
 */
export async function insertSupervisorVacationRequestDrizzle(
  input: NewSupervisorVacationRequest,
): Promise<SupervisorVacationRequest> {
  const id = randomUUID();
  const now = new Date().toISOString();
  const db = getDrizzleDb();

  // Lock, then check, then write — one transaction, arbitrated by Postgres.
  const inserted = await db.transaction(async (tx) => {
    await lockCellWrites(tx);
    const overlap = await findOverlap(tx, input.blocks);
    if (overlap) return false;
    await tx.insert(vacationSupervisorRequests).values({
      id,
      userId: input.userId,
      celula: input.celula,
      status: input.status ?? "pending",
      cancelledAt: null,
      createdAt: now,
      updatedAt: now,
    });
    for (const block of input.blocks) {
      // No onConflictDoNothing: both engines declare PRIMARY KEY
      // (request_id, start_date) (047), so two blocks starting the same day
      // raise in SQLite and must raise here too.
      await tx.insert(vacationSupervisorBlocks).values({
        requestId: id,
        startDate: block.startDate,
        endDate: block.endDate,
        exclEnd: block.exclEnd ?? block.endDate,
      });
    }
    return true;
  });

  if (!inserted) {
    // Diagnosis own vs other: an autocommit read AFTER the transaction.
    const overlap = await findOverlap(db, input.blocks);
    throw overlap && overlap.userId === input.userId
      ? new VacationOwnConflictError()
      : new VacationConflictError();
  }
  const created = await readRequest(id);
  if (!created) throw new Error("La solicitud no se pudo guardar.");
  return created;
}

/**
 * State transition (the DB is the state-machine arbiter):
 * - -> approved: ONLY from pending.
 * - -> cancelled: from pending OR approved.
 */
export async function setSupervisorVacationStatusDrizzle(
  requestId: string,
  status: SupervisorVacationStatus,
): Promise<SupervisorVacationRequest | undefined> {
  const db = getDrizzleDb();
  const now = new Date().toISOString();
  if (status === "approved") {
    // Atomic transition: pending -> approved only, rowcount decides.
    const updated = await db
      .update(vacationSupervisorRequests)
      .set({ status: "approved", updatedAt: now })
      .where(
        and(eq(vacationSupervisorRequests.id, requestId), eq(vacationSupervisorRequests.status, "pending")),
      )
      .returning({ id: vacationSupervisorRequests.id });
    return updated.length > 0 ? readRequest(requestId) : undefined;
  }
  // cancelled: from pending OR approved — the status guard MUST live in the
  // UPDATE's WHERE (the pre-check alone is TOCTOU), same as the original's
  // `WHERE id = ? AND status IN ('pending', 'approved')`.
  const cancelled = await db
    .update(vacationSupervisorRequests)
    .set({ status: "cancelled", cancelledAt: now, updatedAt: now })
    .where(
      and(
        eq(vacationSupervisorRequests.id, requestId),
        inArray(vacationSupervisorRequests.status, ["pending", "approved"]),
      ),
    )
    .returning({ id: vacationSupervisorRequests.id });
  return cancelled.length > 0 ? readRequest(requestId) : undefined;
}

export async function getSupervisorVacationRequestDrizzle(
  requestId: string,
): Promise<SupervisorVacationRequest | undefined> {
  return readRequest(requestId);
}

async function listOrdered(
  where: SQL | undefined,
  order: "asc" | "desc",
): Promise<SupervisorVacationRequest[]> {
  const db = getDrizzleDb();
  const base = db.select().from(vacationSupervisorRequests);
  const headers =
    order === "asc"
      ? await (where ? base.where(where) : base).orderBy(
          asc(vacationSupervisorRequests.createdAt),
          asc(vacationSupervisorRequests.id),
        )
      : await (where ? base.where(where) : base).orderBy(
          desc(vacationSupervisorRequests.createdAt),
          desc(vacationSupervisorRequests.id),
        );
  const ids = headers.map((h) => h.id);
  if (ids.length === 0) return [];
  const blocks = await db
    .select()
    .from(vacationSupervisorBlocks)
    .where(inArray(vacationSupervisorBlocks.requestId, ids));
  return groupRows(headers, blocks);
}

/** One cell's supervisor requests (active + cancelled), by creation. */
export async function listSupervisorVacationsByCelulaDrizzle(
  celula: string,
): Promise<SupervisorVacationRequest[]> {
  return listOrdered(eq(vacationSupervisorRequests.celula, celula), "asc");
}

/** EVERY supervisor request, any cell (global supercell), by creation. */
export async function listAllSupervisorVacationsDrizzle(): Promise<SupervisorVacationRequest[]> {
  return listOrdered(undefined, "asc");
}

/** ONE supervisor's requests (their own). */
export async function listSupervisorVacationsByUserDrizzle(
  userId: string,
): Promise<SupervisorVacationRequest[]> {
  return listOrdered(eq(vacationSupervisorRequests.userId, userId), "desc");
}

// ---------------------------------------------------------------------------
// Config (max_blocks per supervisor — 2 default, 3 at the PM's choice)
// ---------------------------------------------------------------------------

function toConfig(row: typeof vacationSupervisorConfig.$inferSelect): SupervisorVacationConfig {
  return normalizeRowTimestamps({
    userId: row.userId,
    maxBlocks: row.maxBlocks,
    updatedBy: row.updatedBy,
    updatedAt: row.updatedAt,
  });
}

/** Supervisor config with default (missing row = migration default). */
export async function getSupervisorVacationConfigDrizzle(userId: string): Promise<SupervisorVacationConfig> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(vacationSupervisorConfig)
    .where(eq(vacationSupervisorConfig.userId, userId));
  if (!rows[0]) {
    return { userId, maxBlocks: 2, updatedBy: "", updatedAt: "" };
  }
  return toConfig(rows[0]);
}

export async function upsertSupervisorVacationConfigDrizzle(
  userId: string,
  input: { maxBlocks: number; updatedBy: string },
): Promise<SupervisorVacationConfig> {
  const db = getDrizzleDb();
  const now = new Date().toISOString();
  await db
    .insert(vacationSupervisorConfig)
    .values({ userId, maxBlocks: input.maxBlocks, updatedBy: input.updatedBy, updatedAt: now })
    .onConflictDoUpdate({
      target: vacationSupervisorConfig.userId,
      set: { maxBlocks: input.maxBlocks, updatedBy: input.updatedBy, updatedAt: now },
    });
  const rows = await db
    .select()
    .from(vacationSupervisorConfig)
    .where(eq(vacationSupervisorConfig.userId, userId));
  if (!rows[0]) throw new Error(`Supervisor vacation config ${userId} could not be read after upsert.`);
  return toConfig(rows[0]);
}
