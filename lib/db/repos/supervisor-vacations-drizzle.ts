/**
 * Supervisor vacation requests repository — Drizzle (Supabase Postgres)
 * parallel.
 *
 * One-to-one mirror of lib/db/repos/supervisor-vacations.ts: a SEPARATE
 * domain from member vacations (supervisor collision cell is GLOBAL, PM-only
 * approval, no rejection state). Same VR-5 check-then-insert under a
 * process mutex, same own-vs-other conflict diagnosis. Conflict classes are
 * imported from ./vacations (same instanceof as the original, which
 * re-exports them). The libsql functions stay the live path — nothing here
 * is called by production code yet (see lib/db/driver.ts).
 */
import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, inArray, ne, type SQL } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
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
// In-memory write mutex (own queue — separate tables from member vacations)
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
  excludeRequestId?: string,
): Promise<Array<{ requestId: string; userId: string; startDate: string; exclEnd: string }>> {
  const db = getDrizzleDb();
  const conditions = [ne(vacationSupervisorRequests.status, "cancelled")];
  if (excludeRequestId) conditions.push(ne(vacationSupervisorRequests.id, excludeRequestId));
  const rows = await db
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
  blocks: SupervisorVacationBlock[],
): Promise<{ userId: string } | undefined> {
  const active = await activeBlocks();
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

  const inserted = await withWriteMutex(async () => {
    const db = getDrizzleDb();
    const overlap = await findOverlap(input.blocks);
    if (overlap) return false;
    await db.insert(vacationSupervisorRequests).values({
      id,
      userId: input.userId,
      celula: input.celula,
      status: "pending",
      cancelledAt: null,
      createdAt: now,
      updatedAt: now,
    });
    for (const block of input.blocks) {
      await db
        .insert(vacationSupervisorBlocks)
        .values({
          requestId: id,
          startDate: block.startDate,
          endDate: block.endDate,
          exclEnd: block.exclEnd ?? block.endDate,
        })
        .onConflictDoNothing({
          target: [vacationSupervisorBlocks.requestId, vacationSupervisorBlocks.startDate],
        });
    }
    return true;
  });

  if (!inserted) {
    const overlap = await findOverlap(input.blocks);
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
