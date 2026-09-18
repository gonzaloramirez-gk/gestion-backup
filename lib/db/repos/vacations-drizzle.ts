/**
 * Vacation requests repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/vacations.ts (multi-block model, cell
 * race semantics VR-5). The atomic `INSERT ... SELECT ... WHERE NOT EXISTS`
 * becomes a check-then-insert under the same in-memory write mutex: Postgres
 * serializes the writers, and the overlap predicate (always on excl_end,
 * COALESCE for rows without backfill) is evaluated identically in JS over
 * the cell's active blocks. Conflict classes are imported from the original
 * so `instanceof` keeps working after cutover. The libsql functions stay the
 * live path — nothing here is called by production code yet
 * (see lib/db/driver.ts).
 */
import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, inArray, isNull, ne } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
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
// In-memory write mutex (mirrors the original; serializes process writes)
// ---------------------------------------------------------------------------

let writeQueue: Promise<void> = Promise.resolve();

function withWriteMutex<T>(fn: () => Promise<T>): Promise<T> {
  const result = writeQueue.then(fn, fn);
  writeQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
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
  celula: string,
  excludeRequestId?: string,
): Promise<Array<{ requestId: string; memberId: string; startDate: string; exclEnd: string }>> {
  const db = getDrizzleDb();
  const conditions = [eq(vacationRequests.celula, celula), isNull(vacationRequests.cancelledAt)];
  if (excludeRequestId) conditions.push(ne(vacationRequests.id, excludeRequestId));
  const rows = await db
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
  celula: string,
  blocks: VacationBlock[],
  excludeRequestId?: string,
): Promise<{ memberId: string } | undefined> {
  const active = await activeCellBlocks(celula, excludeRequestId);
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

  const inserted = await withWriteMutex(async () => {
    const db = getDrizzleDb();
    const overlap = await findOverlap(input.celula, input.blocks);
    if (overlap) return false;
    await db.insert(vacationRequests).values({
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
      await db
        .insert(vacationBlocks)
        .values({
          requestId: id,
          startDate: block.startDate,
          endDate: block.endDate,
          exclEnd: blockExclEnd(block),
        })
        .onConflictDoNothing({ target: [vacationBlocks.requestId, vacationBlocks.startDate] });
    }
    return true;
  });

  if (!inserted) {
    const overlap = await findOverlap(input.celula, input.blocks);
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

  const updated = await withWriteMutex(async () => {
    const db = getDrizzleDb();
    const current = await db.select().from(vacationRequests).where(eq(vacationRequests.id, id));
    if (!current[0] || current[0].cancelledAt !== null) return false;
    const overlap = await findOverlap(input.celula, input.blocks, id);
    if (overlap) return false;
    await db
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
      .where(and(eq(vacationRequests.id, id), isNull(vacationRequests.cancelledAt)));
    await db.delete(vacationBlocks).where(eq(vacationBlocks.requestId, id));
    for (const block of input.blocks) {
      await db.insert(vacationBlocks).values({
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
    const overlap = await findOverlap(input.celula, input.blocks, id);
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
  await db
    .update(vacationRequests)
    .set({ ...patch, rejectionReason: rejectionReason ?? row.rejectionReason })
    .where(and(eq(vacationRequests.id, id), isNull(vacationRequests.cancelledAt)));
  return readRequest(id);
}
