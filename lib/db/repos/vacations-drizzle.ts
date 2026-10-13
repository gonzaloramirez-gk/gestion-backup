/**
 * Vacation requests repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/vacations.ts (multi-block model, cell
 * race semantics VR-5). The overlap predicate is the same rule as the SQL one
 * (the blocking day is ALWAYS excl_end, COALESCE for rows without backfill) and
 * the conflict classes are imported from the original so `instanceof` keeps
 * working after cutover. The libsql functions stay the live path — nothing here
 * is called by production code yet (see lib/db/driver.ts).
 *
 * VR-5 ("one cell block per member/cell/date") IS ENFORCED BY POSTGRES here.
 * Neither of the two obvious ports holds:
 *
 *  - Copying `INSERT ... SELECT ... WHERE NOT EXISTS` verbatim. It is atomic in
 *    SQLite ONLY because SQLite serializes writers; under READ COMMITTED two
 *    concurrent transactions can BOTH evaluate NOT EXISTS as true (each takes
 *    its snapshot before the other's commit) and both insert. That reproduces
 *    the very race on a different engine.
 *  - The in-process mutex this file used to carry. A mutex is per PROCESS: in a
 *    multi-process or serverless deployment two concurrent requests for the
 *    same cell both read "free" and both insert, so the rule silently stops
 *    holding.
 *
 * MECHANISM: a transaction-scoped ADVISORY LOCK over the invariant's key, taken
 * inside the same transaction as the check and the writes —
 * `SELECT pg_advisory_xact_lock(hashtextextended($key, $seed))`. Postgres itself
 * serializes the lock, so the loser of a race WAITS instead of reading stale
 * state, and because READ COMMITTED takes a fresh snapshot per statement, the
 * loser's overlap SELECT — issued AFTER it acquires the lock — observes the
 * winner's committed blocks, sees the overlap, and rejects itself with the same
 * VacationOwnConflictError / VacationConflictError the original raises on
 * rowsAffected === 0. Exactly one writer wins; the lock is transaction-scoped,
 * so COMMIT or ROLLBACK (including a crash) always releases it and no partial
 * block can survive.
 *
 * Granularity is the CELL, not (cell, day): the invariant is "no two requests
 * of this cell overlap", so a cell-wide key is what makes the check-then-write
 * indivisible. Per-day keys would additionally need a global lock ORDER to stay
 * deadlock-free. Vacation requests are a handful of user submissions per day,
 * so serializing one cell costs nothing measurable.
 *
 * The overlap SELECT itself stays the original's rule, just executed under the
 * lock rather than under a process mutex.
 */
import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";

import { getDrizzleDb, type DrizzleDb } from "../drizzle";
import { members, vacationBlocks, vacationRequests } from "../drizzle-schema";
import type { VacationStatus } from "../schema";
import { vacationStatus } from "@/lib/domain/vacations";
import type { NewVacationRequest, VacationBlock, VacationRequest } from "./vacations";
import { VacationConflictError, VacationOwnConflictError } from "./vacations";
import { normalizeRowTimestamps } from "./normalize-row";

export {
  VacationConflictError,
  VacationOwnConflictError,
  type NewVacationRequest,
  type VacationBlock,
  type VacationRequest,
} from "./vacations";

// ---------------------------------------------------------------------------
// DB-arbitrated VR-5 guard (transaction-scoped advisory lock)
// ---------------------------------------------------------------------------

/** The Drizzle transaction handle, inferred from the shared client. */
type DrizzleTx = Parameters<Parameters<ReturnType<typeof getDrizzleDb>["transaction"]>[0]>[0];

/** Anything a read helper can run on: the pooled client or an open transaction. */
type DrizzleExecutor = DrizzleDb | DrizzleTx;

/**
 * Lock-key namespace for member vacations. `hashtextextended` mixes the seed
 * with the key, so the supervisor domain (its own module, its own seed) never
 * contends with this one, and a hash collision between two cells would only
 * make them serialize against each other — never let both in.
 */
const CELL_LOCK_SEED = 8101;

/**
 * Takes the cell's VR-5 lock. Valid only inside a transaction: the lock is
 * released by COMMIT or ROLLBACK, never by an application-level statement.
 */
async function lockCellWrites(executor: DrizzleExecutor, celula: string): Promise<void> {
  await executor.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`vacations:${celula}`}, ${CELL_LOCK_SEED}))`,
  );
}

/** Effective blocking end of a block. */
function blockExclEnd(block: VacationBlock): string {
  return block.exclEnd ?? block.endDate;
}

type HeaderRow = typeof vacationRequests.$inferSelect & { memberName: string | null };
type BlockRow = typeof vacationBlocks.$inferSelect;

function toHeader(row: HeaderRow): VacationRequest {
  return normalizeRowTimestamps({
    id: row.id,
    userId: row.userId,
    memberId: row.memberId,
    celula: row.celula,
    startDate: row.startDate,
    endDate: row.endDate,
    blocks: [],
    statusSupervisor: row.statusSupervisor as VacationStatus,
    statusPm: row.statusPm as VacationStatus,
    rejectionReason: row.rejectionReason,
    cancelledAt: row.cancelledAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    memberName: row.memberName,
    status: vacationStatus({
      statusSupervisor: row.statusSupervisor as VacationStatus,
      statusPm: row.statusPm as VacationStatus,
      cancelledAt: row.cancelledAt,
    }),
  });
}

function groupRows(headers: HeaderRow[], blocks: BlockRow[]): VacationRequest[] {
  const byId = new Map<string, VacationRequest>();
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

async function readRequests(ids: string[]): Promise<VacationRequest[]> {
  if (ids.length === 0) return [];
  const db = getDrizzleDb();
  const headers = await db
    .select({ request: vacationRequests, memberName: members.name })
    .from(vacationRequests)
    .leftJoin(members, eq(members.id, vacationRequests.memberId))
    .where(inArray(vacationRequests.id, ids));
  const headerRows = headers.map((h) => ({ ...h.request, memberName: h.memberName }));
  const blocks = await db
    .select()
    .from(vacationBlocks)
    .where(inArray(vacationBlocks.requestId, ids));
  return groupRows(headerRows, blocks);
}

async function readRequest(id: string): Promise<VacationRequest | undefined> {
  return (await readRequests([id]))[0];
}

/** Envelope of the request: min block start / max block end. */
function envelope(blocks: VacationBlock[]): { startDate: string; endDate: string } {
  return {
    startDate: blocks.reduce((min, block) => (block.startDate < min ? block.startDate : min), blocks[0].startDate),
    endDate: blocks.reduce((max, block) => (block.endDate > max ? block.endDate : max), blocks[0].endDate),
  };
}

/**
 * Active (non-cancelled) blocks of a cell — the overlap authority. Same
 * rule as the SQL: the blocking day is ALWAYS excl_end (COALESCE for rows
 * without backfill).
 */
async function activeCellBlocks(
  executor: DrizzleExecutor,
  celula: string,
  excludeRequestId?: string,
): Promise<Array<{ requestId: string; memberId: string; startDate: string; exclEnd: string }>> {
  const conditions = [eq(vacationRequests.celula, celula), isNull(vacationRequests.cancelledAt)];
  if (excludeRequestId) conditions.push(ne(vacationRequests.id, excludeRequestId));
  const rows = await executor
    .select({
      requestId: vacationBlocks.requestId,
      memberId: vacationRequests.memberId,
      startDate: vacationBlocks.startDate,
      endDate: vacationBlocks.endDate,
      exclEnd: vacationBlocks.exclEnd,
    })
    .from(vacationBlocks)
    .innerJoin(vacationRequests, eq(vacationRequests.id, vacationBlocks.requestId))
    .where(and(...conditions));
  return rows.map((row) => ({
    requestId: row.requestId,
    memberId: row.memberId,
    startDate: row.startDate,
    exclEnd: row.exclEnd ?? row.endDate,
  }));
}

/** Finds the first active cell block overlapping ANY new block (own vs other diagnosis). */
async function findOverlap(
  executor: DrizzleExecutor,
  celula: string,
  blocks: VacationBlock[],
  excludeRequestId?: string,
): Promise<{ memberId: string } | undefined> {
  const active = await activeCellBlocks(executor, celula, excludeRequestId);
  for (const block of blocks) {
    const newStart = block.startDate;
    const newEnd = block.exclEnd ?? block.endDate;
    const hit = active.find(
      (row) => row.startDate <= newEnd && row.exclEnd >= newStart,
    );
    if (hit) return { memberId: hit.memberId };
  }
  return undefined;
}

/**
 * Inserts a request ONLY when no day of any block overlaps an active
 * (non-cancelled) request of the same cell. Throws VacationOwnConflictError
 * / VacationConflictError when it loses the race.
 */
export async function insertVacationRequestDrizzle(input: NewVacationRequest): Promise<VacationRequest> {
  const id = randomUUID();
  const now = new Date().toISOString();
  const { startDate, endDate } = envelope(input.blocks);
  const db = getDrizzleDb();

  // Lock, then check, then write — one transaction, arbitrated by Postgres.
  const inserted = await db.transaction(async (tx) => {
    await lockCellWrites(tx, input.celula);
    const overlap = await findOverlap(tx, input.celula, input.blocks);
    if (overlap) return false;
    await tx.insert(vacationRequests).values({
      id,
      userId: input.userId,
      memberId: input.memberId,
      celula: input.celula,
      startDate,
      endDate,
      blocks: input.blocks.length,
      statusSupervisor: "pending",
      statusPm: "pending",
      rejectionReason: null,
      cancelledAt: null,
      createdAt: now,
      updatedAt: now,
    });
    for (const block of input.blocks) {
      // No onConflictDoNothing: both engines declare PRIMARY KEY
      // (request_id, start_date), so two blocks starting the same day raise
      // in SQLite and must raise here too. Silently dropping the second would
      // persist a request whose `blocks` count no longer matches its rows.
      await tx.insert(vacationBlocks).values({
        requestId: id,
        startDate: block.startDate,
        endDate: block.endDate,
        exclEnd: blockExclEnd(block),
      });
    }
    return true;
  });

  if (!inserted) {
    // Diagnosis own vs other: an autocommit read AFTER the transaction (a read
    // is never inside the lock), exactly like the original.
    const overlap = await findOverlap(db, input.celula, input.blocks);
    throw overlap && overlap.memberId === input.memberId
      ? new VacationOwnConflictError()
      : new VacationConflictError();
  }
  const created = await readRequest(id);
  if (!created) throw new Error("La solicitud no se pudo guardar.");
  return created;
}

/**
 * Post-approval edit: replaces blocks and resets BOTH approvals to pending
 * ONLY when the new blocks overlap nothing else active in the cell.
 */
export async function updateVacationRequestBlocksDrizzle(
  id: string,
  input: { blocks: VacationBlock[]; celula: string },
): Promise<VacationRequest> {
  const now = new Date().toISOString();
  const { startDate, endDate } = envelope(input.blocks);
  const db = getDrizzleDb();

  const updated = await db.transaction(async (tx) => {
    await lockCellWrites(tx, input.celula);
    const current = await tx.select().from(vacationRequests).where(eq(vacationRequests.id, id));
    if (!current[0] || current[0].cancelledAt !== null) return false;
    const overlap = await findOverlap(tx, input.celula, input.blocks, id);
    if (overlap) return false;
    // The rowcount is the arbiter, as in the original: a request cancelled
    // while we held the lock matches 0 rows, and the block rewrite below is
    // then never reached.
    const written = await tx
      .update(vacationRequests)
      .set({
        startDate,
        endDate,
        blocks: input.blocks.length,
        statusSupervisor: "pending",
        statusPm: "pending",
        rejectionReason: null,
        updatedAt: now,
      })
      .where(and(eq(vacationRequests.id, id), isNull(vacationRequests.cancelledAt)))
      .returning({ id: vacationRequests.id });
    if (written.length === 0) return false;
    await tx.delete(vacationBlocks).where(eq(vacationBlocks.requestId, id));
    for (const block of input.blocks) {
      await tx.insert(vacationBlocks).values({
        requestId: id,
        startDate: block.startDate,
        endDate: block.endDate,
        exclEnd: blockExclEnd(block),
      });
    }
    return true;
  });

  if (!updated) {
    const request = await readRequest(id);
    if (!request) throw new Error("Solicitud no encontrada.");
    if (request.cancelledAt) throw new Error("El pedido fue cancelado.");
    const overlap = await findOverlap(db, input.celula, input.blocks, id);
    throw overlap && overlap.memberId === request.memberId
      ? new VacationOwnConflictError()
      : new VacationConflictError();
  }
  const next = await readRequest(id);
  if (!next) throw new Error("Solicitud no encontrada.");
  return next;
}

export async function cancelVacationRequestDrizzle(id: string): Promise<VacationRequest | undefined> {
  const db = getDrizzleDb();
  const now = new Date().toISOString();
  // Single conditional UPDATE (no pre-check): the real rowcount decides. An
  // already-cancelled request matches 0 rows -> undefined, same as the
  // original's `changes === 0`.
  const updated = await db
    .update(vacationRequests)
    .set({ cancelledAt: now, updatedAt: now })
    .where(and(eq(vacationRequests.id, id), isNull(vacationRequests.cancelledAt)))
    .returning({ id: vacationRequests.id });
  if (updated.length === 0) return undefined;
  return readRequest(id);
}

export async function getVacationRequestDrizzle(id: string): Promise<VacationRequest | undefined> {
  return readRequest(id);
}

/** One cell's requests (active + cancelled), by envelope. */
export async function listVacationsByCelulaDrizzle(celula: string): Promise<VacationRequest[]> {
  const db = getDrizzleDb();
  const headers = await db
    .select({ request: vacationRequests, memberName: members.name })
    .from(vacationRequests)
    .leftJoin(members, eq(members.id, vacationRequests.memberId))
    .where(eq(vacationRequests.celula, celula))
    .orderBy(asc(vacationRequests.startDate), asc(vacationRequests.createdAt));
  const ids = headers.map((h) => h.request.id);
  if (ids.length === 0) return [];
  const blocks = await db.select().from(vacationBlocks).where(inArray(vacationBlocks.requestId, ids));
  return groupRows(
    headers.map((h) => ({ ...h.request, memberName: h.memberName })),
    blocks,
  );
}

/** One member's requests (their own in that cell). */
export async function listVacationsByMemberDrizzle(memberId: string): Promise<VacationRequest[]> {
  const db = getDrizzleDb();
  const headers = await db
    .select({ request: vacationRequests, memberName: members.name })
    .from(vacationRequests)
    .leftJoin(members, eq(members.id, vacationRequests.memberId))
    .where(eq(vacationRequests.memberId, memberId))
    .orderBy(desc(vacationRequests.startDate), desc(vacationRequests.createdAt));
  const ids = headers.map((h) => h.request.id);
  if (ids.length === 0) return [];
  const blocks = await db
    .select()
    .from(vacationBlocks)
    .where(inArray(vacationBlocks.requestId, ids));
  return groupRows(
    headers.map((h) => ({ ...h.request, memberName: h.memberName })),
    blocks,
  );
}

/** One approval-column transition (supervisor or PM). */
export async function setVacationApprovalDrizzle(
  id: string,
  column: "status_supervisor" | "status_pm",
  status: VacationStatus,
  rejectionReason: string | null,
): Promise<VacationRequest | undefined> {
  const db = getDrizzleDb();
  const now = new Date().toISOString();
  const current = await db.select().from(vacationRequests).where(eq(vacationRequests.id, id));
  const row = current[0];
  if (!row || row.cancelledAt !== null) return undefined;
  const patch =
    column === "status_supervisor"
      ? { statusSupervisor: status, updatedAt: now }
      : { statusPm: status, updatedAt: now };
  const written = await db
    .update(vacationRequests)
    // COALESCE against the live column INSIDE the UPDATE (mirror of the libsql
    // statement): preserving `row.rejectionReason` read beforehand lets a
    // concurrent rejection be silently erased by a stale approval.
    .set({
      ...patch,
      rejectionReason: sql`COALESCE(${rejectionReason}, ${vacationRequests.rejectionReason})`,
    })
    .where(and(eq(vacationRequests.id, id), isNull(vacationRequests.cancelledAt)))
    .returning({ id: vacationRequests.id });
  // Mirror libsql `changes === 0`: if the UPDATE matched no row (a concurrent
  // cancel set cancelled_at between the read above and this write) the answer
  // is undefined, not a stale re-read that reports a cancelled request as if it
  // had just been approved.
  if (written.length === 0) return undefined;
  return readRequest(id);
}
