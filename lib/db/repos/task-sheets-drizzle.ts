/**
 * Task-sheet repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/task-sheets.ts: sheet member mapping,
 * immutable sheet rows (content-dedupe + timestamp backfill), daily stats,
 * derived payload, goals and day-first rows. Adaptations: multi-row INSERT
 * placeholders become one Drizzle insert per row in chunks of 500 (same
 * chunk size), INSERT OR IGNORE becomes onConflictDoNothing, the SQLite
 * INDEXED BY hints are dropped (Postgres plans the same indexes itself),
 * and the LIKE backfill predicate is mirrored in JS (same helper) with the
 * SQL predicate kept as a safety net). Batch day-stat writes keep libsql's
 * atomic `client.batch()` unit as one `db.transaction()` per 500-row chunk.
 * The libsql functions stay the live
 * path — nothing here is called by production code yet (see lib/db/driver.ts).
 */
import { randomUUID } from "node:crypto";

import { and, asc, avg, eq, gte, inArray, isNotNull, lte, max, sql } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import {
  taskDailyStats,
  taskDayFirstRows,
  taskGoals,
  taskSheetDerived,
  taskSheetMembers,
  taskSheetRows,
  tasks,
} from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import type {
  TaskDayStat,
  TaskGoal,
  TaskSheetMember,
  TaskSheetRow,
  TaskSheetRowSpanWithTask,
} from "@/lib/domain";
import type { InsertSheetRowsResult, TaskDoneStatByMemberRow, TaskDoneStatRow, TaskSheetCoverageByMemberRow, TaskSheetCoverageRow } from "./task-sheets";

type SheetRow = typeof taskSheetRows.$inferSelect;
type StatRow = typeof taskDailyStats.$inferSelect;
type GoalRow = typeof taskGoals.$inferSelect;

/** The Drizzle transaction handle, inferred from the shared client. */
type DrizzleTx = Parameters<Parameters<ReturnType<typeof getDrizzleDb>["transaction"]>[0]>[0];

/** Anything the day-stat upsert can run on: the pooled client or an open transaction. */
type DrizzleExecutor = ReturnType<typeof getDrizzleDb> | DrizzleTx;

function toMember(row: typeof taskSheetMembers.$inferSelect): TaskSheetMember {
  return { taskId: row.taskId, memberId: row.memberId, sheetUser: row.sheetUser };
}

function toStat(row: StatRow): TaskDayStat {
  const stat: TaskDayStat = {
    taskId: row.taskId,
    memberId: row.memberId,
    date: row.date,
    result: row.result as TaskDayStat["result"],
    count: row.count,
  };
  // These columns are nullable in SQLite (INTEGER DEFAULT 0); null behaves
  // like the 0 default for the gap/elapsed aggregates.
  const rowsWithElapsed = row.rowsWithElapsed ?? 0;
  if (rowsWithElapsed > 0) {
    stat.avgElapsedSeconds = row.avgElapsedSeconds ?? undefined;
    stat.minElapsedSeconds = row.minElapsedSeconds ?? undefined;
    stat.maxElapsedSeconds = row.maxElapsedSeconds ?? undefined;
    stat.rowsWithElapsed = rowsWithElapsed;
  }
  // Gap fields only with gaps; COVERAGE always (the timeline needs it even
  // with gap_count 0 — continuous work).
  const gapCount = row.gapCount ?? 0;
  if (gapCount > 0) {
    stat.totalGapSeconds = row.totalGapSeconds ?? 0;
    stat.maxGapSeconds = row.maxGapSeconds ?? 0;
    stat.gapCount = gapCount;
  }
  if (row.coverageStart || row.coverageEnd) {
    stat.coverageStart = row.coverageStart ?? undefined;
    stat.coverageEnd = row.coverageEnd ?? undefined;
  }
  return stat;
}

function toGoal(row: GoalRow): TaskGoal {
  let memberIds: string[] = [];
  try {
    const parsed = JSON.parse(row.memberIds ?? "[]");
    if (Array.isArray(parsed)) memberIds = parsed;
  } catch {
    // Legacy rows default to empty (all members).
  }
  return normalizeRowTimestamps({
    id: row.id,
    userId: row.userId,
    taskId: row.taskId,
    name: row.name,
    target: row.target,
    type: row.type as TaskGoal["type"],
    status: row.status as TaskGoal["status"],
    memberIds,
    startDate: row.startDate ?? null,
    endDate: row.endDate ?? null,
    createdAt: row.createdAt,
  });
}

function toSheetRow(row: SheetRow): TaskSheetRow {
  return {
    id: row.id,
    taskId: row.taskId,
    memberId: row.memberId,
    date: row.date,
    result: row.result as TaskSheetRow["result"],
    timestampStart: row.timestampStart,
    timestampEnd: row.timestampEnd,
    elapsedSeconds: row.elapsedSeconds,
    sortOrder: row.sortOrder,
    detailJson: row.detailJson,
    offeringAttValorDecision: row.offeringAttValorDecision,
    rivalAttValorDecision: row.rivalAttValorDecision,
    productId: row.productId,
  };
}

/**
 * Narrow render-projection mapper — the Drizzle twin of task-sheets.ts
 * `toSheetRowSpanWithTask`. The trimmed non-empty product travels in the
 * projection; empty/null OMITS the key entirely (no payload widening for legacy
 * rows, span-only fallback downstream), which is why this is not
 * `productId: row.productId ?? null`.
 */
function toSheetRowSpanWithTaskDrizzle(row: {
  taskId: string;
  memberId: string;
  date: string;
  timestampStart: string | null;
  timestampEnd: string | null;
  productId: string | null;
}): TaskSheetRowSpanWithTask {
  const base = {
    memberId: row.memberId,
    date: row.date,
    timestampStart: row.timestampStart,
    timestampEnd: row.timestampEnd,
  };
  const product = row.productId?.trim() ? row.productId.trim() : null;
  return product ? { taskId: row.taskId, ...base, productId: product } : { taskId: row.taskId, ...base };
}

// ---------------------------------------------------------------------------
// Task members (member <-> sheet user)
// ---------------------------------------------------------------------------

export async function listTaskSheetMembersDrizzle(taskId: string): Promise<TaskSheetMember[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(taskSheetMembers)
    .where(eq(taskSheetMembers.taskId, taskId))
    .orderBy(asc(taskSheetMembers.sheetUser));
  return rows.map(toMember);
}

/** Replaces the whole member mapping of a task (delete + insert). */
export async function replaceTaskSheetMembersDrizzle(
  taskId: string,
  members: Array<{ memberId: string; sheetUser: string }>,
): Promise<void> {
  const db = getDrizzleDb();
  await db.delete(taskSheetMembers).where(eq(taskSheetMembers.taskId, taskId));
  for (const member of members) {
    if (!member.memberId || !member.sheetUser.trim()) continue;
    await db.insert(taskSheetMembers).values({
      taskId,
      memberId: member.memberId,
      sheetUser: member.sheetUser.trim(),
    });
  }
  // CAPA 1: the manual remap is a parse input — a remap with the same CSV must
  // run full (the stored hash no longer holds) and moves the content version.
  await db
    .update(tasks)
    .set({ sheetCsvHash: null, sheetContentVersion: sql`${tasks.sheetContentVersion} + 1` })
    .where(eq(tasks.id, taskId));
}

/** Inserts or updates one member <-> sheet-user link (auto-match persists here). */
export async function upsertTaskSheetMemberDrizzle(
  taskId: string,
  memberId: string,
  sheetUser: string,
): Promise<void> {
  const db = getDrizzleDb();
  const nextSheetUser = sheetUser.trim();
  // Same CONDITIONAL upsert as the original
  // (`ON CONFLICT ... DO UPDATE SET sheet_user = excluded.sheet_user WHERE
  // task_sheet_members.sheet_user IS NOT excluded.sheet_user`,
  // task-sheets.ts:151-159): the row is only rewritten when the sheet user
  // really changes. `IS NOT` is the null-safe comparison, so `IS DISTINCT FROM`
  // is its exact standard-SQL equivalent; an UNCONDITIONAL overwrite here lets
  // a stale writer revert a mapping the user just set.
  const changed = await db
    .insert(taskSheetMembers)
    .values({ taskId, memberId, sheetUser: nextSheetUser })
    .onConflictDoUpdate({
      target: [taskSheetMembers.taskId, taskSheetMembers.memberId],
      set: { sheetUser: nextSheetUser },
      setWhere: sql`${taskSheetMembers.sheetUser} IS DISTINCT FROM excluded.sheet_user`,
    })
    .returning({ memberId: taskSheetMembers.memberId });
  // RETURNING yields a row for a fresh INSERT and for an UPDATE that passed the
  // WHERE, and nothing when the conditional branch was skipped — the same
  // `changes > 0` signal the original reads from rowsAffected.
  if (changed.length === 0) return;
  await db
    .update(tasks)
    .set({ sheetContentVersion: sql`${tasks.sheetContentVersion} + 1` })
    .where(eq(tasks.id, taskId));
}

// ---------------------------------------------------------------------------
// Individual sheet rows (immutable log, CSV order preserved)
// ---------------------------------------------------------------------------

/**
 * Exact JS mirror of the backfill `timestamp_start NOT LIKE
 * '____-__-__ __:__:__'` predicate (`_` = any single char, exact length 19
 * with `-`,`-`,` `,`:`,`:` at 4,7,10,13,16).
 */
function matchesBackfillLikePattern(value: string): boolean {
  return (
    value.length === 19 &&
    value[4] === "-" &&
    value[7] === "-" &&
    value[10] === " " &&
    value[13] === ":" &&
    value[16] === ":"
  );
}

/** Effective UNIQUE slot key: (member, date, sort_order). */
function slotKey(memberId: string, date: string, sortOrder: number): string {
  return `${memberId}|${date}|${sortOrder}`;
}

/**
 * Group within which a free slot is searched when reassigning: (member, date).
 * It is the same group the effective UNIQUE indexes — searching inside
 * (member, date, result) could return a slot that clashes with another row of
 * the same person/day with a different result.
 */
function slotGroupKey(memberId: string, date: string): string {
  return `${memberId}|${date}`;
}

export type SheetRowInput = {
  memberId: string
  date: string
  /** Classified result or raw COMBINAR compound (e.g. "match+not_found"). */
  result: string
  timestampStart: string | null
  timestampEnd: string | null
  elapsedSeconds: number | null
  sortOrder: number
  detailJson?: string | null
  offeringAttValorDecision?: string | null
  rivalAttValorDecision?: string | null
  /** GLOBAL_USER_PRODUCT_ID (optional): second copy with the same (task, member, date, product) is ignored. */
  productId?: string | null
};

/**
 * Appends sheet rows for a task (immutable model: never deletes). Content
 * dedupe runs in JS over the batch dates; timestamp backfill updates rows
 * that arrived without usable time. Returns inserted/updated counts — the
 * sync skips the stats recompute when both are 0.
 */
export async function insertSheetRowsDrizzle(
  taskId: string,
  rows: SheetRowInput[],
): Promise<InsertSheetRowsResult> {
  if (rows.length === 0) return { inserted: 0, updated: 0, colisiones: 0, slotsReasignados: 0 };
  const db = getDrizzleDb();

  const batchDates = [...new Set(rows.map((row) => row.date))];
  const existingRows = await db
    .select({
      memberId: taskSheetRows.memberId,
      date: taskSheetRows.date,
      result: taskSheetRows.result,
      timestampStart: taskSheetRows.timestampStart,
      timestampEnd: taskSheetRows.timestampEnd,
      elapsedSeconds: taskSheetRows.elapsedSeconds,
      detailJson: taskSheetRows.detailJson,
      offeringAttValorDecision: taskSheetRows.offeringAttValorDecision,
      rivalAttValorDecision: taskSheetRows.rivalAttValorDecision,
      sortOrder: taskSheetRows.sortOrder,
    })
    .from(taskSheetRows)
    .where(and(eq(taskSheetRows.taskId, taskId), inArray(taskSheetRows.date, batchDates)));
  const knownKeys = new Set(
    existingRows.map(
      (r) =>
        `${taskId}|${r.memberId}|${r.date}|${r.result}|${r.timestampStart ?? ""}|${r.timestampEnd ?? ""}|${r.elapsedSeconds ?? -1}|${r.detailJson ?? ""}|${r.offeringAttValorDecision ?? ""}|${r.rivalAttValorDecision ?? ""}`,
    ),
  );
  const newRows = rows.filter((row) => {
    const key =
      `${taskId}|${row.memberId}|${row.date}|${row.result}|${row.timestampStart ?? ""}|${row.timestampEnd ?? ""}|${row.elapsedSeconds ?? -1}|${row.detailJson ?? ""}|${row.offeringAttValorDecision ?? ""}|${row.rivalAttValorDecision ?? ""}`;
    return !knownKeys.has(key);
  });

  // Slots of existing rows awaiting a timestamp backfill. Computed BEFORE the
  // collision resolution because the resolver needs them to tell "the same row
  // with its time recovered" from "a genuinely different row". The backfill key
  // DOES include `result`: the UPDATE below filters by result, so a legacy row
  // with another result in the same slot is not the one to touch.
  const backfillKeys = new Set<string>();
  for (const row of existingRows) {
    if (row.timestampStart === null || !matchesBackfillLikePattern(row.timestampStart)) {
      backfillKeys.add(`${row.memberId}|${row.date}|${row.result}|${row.sortOrder}`);
    }
  }

  // -----------------------------------------------------------------------
  // POSITION collisions resolved, not discarded (migration 092).
  //
  // The effective UNIQUE is (task, member, date, sort_order) and the INSERT
  // used to be `OR IGNORE`: a new row landing on a slot occupied by OTHER
  // content was silently lost. The content dedupe above already guarantees a
  // row whose slot is occupied by ITS OWN previous copy never reaches here, so
  // an occupied slot at this point is ALWAYS different content → a real
  // collision, and the answer is to reassign the slot, not drop the row.
  //
  // EXCEPTION: if the slot's occupant is a LEGACY row without usable time (in
  // `backfillKeys`), the incoming row is NOT a collision: it is the SAME
  // physical row with the time recovered (the AM/PM parse fix). It is skipped
  // here and updated by the backfill below.
  // -----------------------------------------------------------------------
  const occupiedSlots = new Set<string>();
  const maxSortOrderByGroup = new Map<string, number>();
  for (const row of existingRows) {
    occupiedSlots.add(slotKey(row.memberId, row.date, row.sortOrder));
    const group = slotGroupKey(row.memberId, row.date);
    const current = maxSortOrderByGroup.get(group);
    if (current === undefined || row.sortOrder > current) {
      maxSortOrderByGroup.set(group, row.sortOrder);
    }
  }
  let colisiones = 0;
  let slotsReasignados = 0;
  const prepared = newRows.flatMap((row) => {
    const group = slotGroupKey(row.memberId, row.date);
    const slot = slotKey(row.memberId, row.date, row.sortOrder);
    if (!occupiedSlots.has(slot)) {
      occupiedSlots.add(slot);
      const current = maxSortOrderByGroup.get(group);
      if (current === undefined || row.sortOrder > current) {
        maxSortOrderByGroup.set(group, row.sortOrder);
      }
      return [row];
    }
    if (backfillKeys.has(`${row.memberId}|${row.date}|${row.result}|${row.sortOrder}`)) return [];
    colisiones += 1;
    // First free slot above the group's max: mirror sort_orders are sparse row
    // numbers (the push sends pages with an explicit `fila`), so "max + 1" only
    // collides with a row already taken by another row of the same batch — the
    // while loop handles that.
    let candidate = (maxSortOrderByGroup.get(group) ?? 0) + 1;
    while (occupiedSlots.has(slotKey(row.memberId, row.date, candidate))) {
      candidate += 1;
    }
    occupiedSlots.add(slotKey(row.memberId, row.date, candidate));
    maxSortOrderByGroup.set(group, candidate);
    slotsReasignados += 1;
    return [{ ...row, sortOrder: candidate }];
  });

  const CHUNK = 500;
  let inserted = 0;
  let updated = 0;
  for (let i = 0; i < prepared.length; i += CHUNK) {
    const chunk = prepared.slice(i, i + CHUNK);
    // ONE multi-row INSERT per chunk instead of one per row. `onConflictDoNothing`
    // + `returning()` keeps the exact semantics: only rows really inserted are
    // counted, and the parameter count (500 x 12) stays far below 65535.
    const before = await db
      .insert(taskSheetRows)
      .values(
        chunk.map((row) => ({
          taskId,
          memberId: row.memberId,
          date: row.date,
          result: row.result,
          timestampStart: row.timestampStart,
          timestampEnd: row.timestampEnd,
          elapsedSeconds: row.elapsedSeconds,
          sortOrder: row.sortOrder,
          detailJson: row.detailJson ?? null,
          offeringAttValorDecision: row.offeringAttValorDecision ?? null,
          rivalAttValorDecision: row.rivalAttValorDecision ?? null,
          productId: row.productId?.trim() || null,
        })),
      )
      .onConflictDoNothing()
      .returning({ id: taskSheetRows.id });
    inserted += before.length;
  }
  if (inserted !== prepared.length) {
    console.warn(
      `[task-sheets] insertSheetRowsDrizzle: ${prepared.length - inserted} filas descartadas por conflicto de slot sin resolver (task ${taskId}). Es un bug: la reasignación de slots debería haberlo evitado.`,
    );
  }

  // The predicate travels inside the UPDATE, mirroring the libsql WHERE:
  // selecting first and writing by id lets a concurrent normalizer win and
  // still be overwritten by this stale payload (and counted as updated).
  const backfillRows = rows.filter(
    (row) =>
      !!row.timestampStart &&
      !!row.timestampEnd &&
      backfillKeys.has(`${row.memberId}|${row.date}|${row.result}|${row.sortOrder}`),
  );
  for (let i = 0; i < backfillRows.length; i += CHUNK) {
    const chunk = backfillRows.slice(i, i + CHUNK);
    // One `db.transaction()` PER CHUNK — the exact atomic unit of the libsql
    // `client.batch(chunk, "write")`, same shape as upsertDayStatsBatchDrizzle
    // below. A failure mid-chunk now rolls the whole chunk back instead of
    // leaving a half-applied prefix that no reader could distinguish from a
    // real result mix.
    const touched = await db.transaction(async (tx) => {
      let written = 0;
      for (const row of chunk) {
        const rows = await tx
          .update(taskSheetRows)
          .set({
            timestampStart: row.timestampStart,
            timestampEnd: row.timestampEnd,
            elapsedSeconds: row.elapsedSeconds,
          })
          .where(
            and(
              eq(taskSheetRows.taskId, taskId),
              eq(taskSheetRows.memberId, row.memberId),
              eq(taskSheetRows.date, row.date),
              eq(taskSheetRows.result, row.result),
              eq(taskSheetRows.sortOrder, row.sortOrder),
              sql`(${taskSheetRows.timestampStart} IS NULL OR ${taskSheetRows.timestampStart} NOT LIKE '____-__-__ __:__:__')`,
            ),
          )
          // Only rows the UPDATE really touched count as `updated` (libsql uses
          // rowsAffected), not every row the stale SELECT matched.
          .returning({ id: taskSheetRows.id });
        written += rows.length;
      }
      return written;
    });
    updated += touched;
  }
  // Migration 089 maintains the hourly aggregate transactionally on every raw
  // row mutation, including the timestamp backfill, so no full-day reread is
  // needed. The derived payload IS invalidated by those mutations: without the
  // bump below a task whose rows or hours changed keeps serving its previous
  // payload as if it were current.
  if (inserted > 0 || updated > 0) {
    await db
      .update(tasks)
      .set({ sheetContentVersion: sql`${tasks.sheetContentVersion} + 1` })
      .where(eq(tasks.id, taskId));
  }
  return { inserted, updated, colisiones, slotsReasignados };
}

/** Individual rows of a member on a date (sorted by sort_order). */
export async function listSheetRowsDrizzle(
  taskId: string,
  memberId: string,
  date: string,
): Promise<TaskSheetRow[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(taskSheetRows)
    .where(
      and(
        eq(taskSheetRows.taskId, taskId),
        eq(taskSheetRows.memberId, memberId),
        eq(taskSheetRows.date, date),
      ),
    )
    .orderBy(asc(taskSheetRows.sortOrder));
  return rows.map(toSheetRow);
}

/** Every row of a task (builds the view Map). */
export async function listAllSheetRowsDrizzle(taskId: string): Promise<TaskSheetRow[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(taskSheetRows)
    .where(eq(taskSheetRows.taskId, taskId))
    .orderBy(asc(taskSheetRows.memberId), asc(taskSheetRows.date), asc(taskSheetRows.sortOrder));
  return rows.map(toSheetRow);
}

/** Every row of a task from a cutoff date on (immutable-model recompute). */
export async function listSheetRowsFromDateDrizzle(
  taskId: string,
  fromDate: string,
): Promise<TaskSheetRow[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(taskSheetRows)
    .where(and(eq(taskSheetRows.taskId, taskId), gte(taskSheetRows.date, fromDate)))
    .orderBy(asc(taskSheetRows.memberId), asc(taskSheetRows.date), asc(taskSheetRows.sortOrder));
  return rows.map(toSheetRow);
}

/**
 * Last `timestamp_end` per task on ONE date - the "how far did the mirror get
 * today" snapshot for the intake /health `lagSeconds`. `null` for tasks with no
 * timed rows that date. Returns the raw DB value (TEXT `YYYY-MM-DD HH:MM:SS`,
 * ART); the caller converts it to a latency. Mirrors task-sheets.ts
 * `listSheetLastEndByTask`.
 */
export async function listSheetLastEndByTaskDrizzle(
  date: string,
): Promise<Array<{ taskId: string; lastEnd: string | null }>> {
  const rows = await getDrizzleDb()
    .select({ taskId: taskSheetRows.taskId, lastEnd: max(taskSheetRows.timestampEnd) })
    .from(taskSheetRows)
    .where(and(eq(taskSheetRows.date, date), isNotNull(taskSheetRows.timestampEnd)))
    .groupBy(taskSheetRows.taskId)
    .catch(() => [] as Array<{ taskId: string; lastEnd: string | null }>);
  return rows.map((row) => ({ taskId: row.taskId, lastEnd: row.lastEnd }));
}

/** Rows of EXACT dates - the sync's incremental recompute (no full history). */
export async function listSheetRowsByDatesDrizzle(taskId: string, dates: string[]): Promise<TaskSheetRow[]> {
  if (dates.length === 0) return [];
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(taskSheetRows)
    .where(and(eq(taskSheetRows.taskId, taskId), inArray(taskSheetRows.date, dates)))
    .orderBy(asc(taskSheetRows.memberId), asc(taskSheetRows.date), asc(taskSheetRows.sortOrder));
  return rows.map(toSheetRow);
}

/**
 * Narrow render projection of SEVERAL tasks × SEVERAL dates in ONE query
 * (`task_id IN (…) AND date IN (…)`): replaces the per-task round trip the
 * baches overview used to make. Returns the render columns and orders by
 * (task_id, member_id, date, sort_order), so the array for EACH task is
 * IDENTICAL to what `listSheetRowSpansByDates` returns — same rows, same order —
 * and no downstream math changes. Mirrors task-sheets.ts
 * `listSheetRowSpansByTaskIds`.
 *
 * The SQLite `INDEXED BY idx_sheet_rows_task_date` hint is dropped: Postgres
 * plans that same (task_id, date, member_id, sort_order) index itself.
 *
 * Chunking differs from the libsql original and that is deliberate. The original
 * capped each statement at MAX_SHEET_SPAN_PARAMS (900) SQLite VARIABLES because
 * older SQLite builds default to SQLITE_MAX_VARIABLE_NUMBER = 999. Postgres
 * allows 65535 bind parameters per statement, so chunking here would only add
 * round trips. The per-chunk ordering guarantee still holds by construction: a
 * task is never split across two inArray lists, and the ORDER BY is applied to
 * every chunk, so concatenating them yields the same global order the single
 * ordered read produces.
 */
export async function listSheetRowSpansByTaskIdsDrizzle(
  taskIds: string[],
  dates: string[],
  memberIds?: readonly string[],
): Promise<TaskSheetRowSpanWithTask[]> {
  const uniqTaskIds = [...new Set(taskIds)];
  const uniqDates = [...new Set(dates)];
  const uniqMemberIds = memberIds ? [...new Set(memberIds)] : null;
  if (uniqTaskIds.length === 0 || uniqDates.length === 0) return [];
  if (uniqMemberIds !== null && uniqMemberIds.length === 0) return [];
  const db = getDrizzleDb();
  const filters = [
    inArray(taskSheetRows.taskId, uniqTaskIds),
    inArray(taskSheetRows.date, uniqDates),
  ];
  if (uniqMemberIds !== null) filters.push(inArray(taskSheetRows.memberId, uniqMemberIds));
  const rows = await db
    .select({
      taskId: taskSheetRows.taskId,
      memberId: taskSheetRows.memberId,
      date: taskSheetRows.date,
      timestampStart: taskSheetRows.timestampStart,
      timestampEnd: taskSheetRows.timestampEnd,
      productId: taskSheetRows.productId,
    })
    .from(taskSheetRows)
    .where(and(...filters))
    .orderBy(
      asc(taskSheetRows.taskId),
      asc(taskSheetRows.memberId),
      asc(taskSheetRows.date),
      asc(taskSheetRows.sortOrder),
    );
  return rows.map((row) => toSheetRowSpanWithTaskDrizzle(row));
}

/** Rows of ONE member on EXACT dates (on-demand timeline). */
export async function listSheetRowsByMemberAndDatesDrizzle(
  taskId: string,
  memberId: string,
  dates: string[],
): Promise<TaskSheetRow[]> {
  if (dates.length === 0) return [];
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(taskSheetRows)
    .where(
      and(
        eq(taskSheetRows.taskId, taskId),
        inArray(taskSheetRows.date, dates),
        eq(taskSheetRows.memberId, memberId),
      ),
    )
    .orderBy(asc(taskSheetRows.memberId), asc(taskSheetRows.date), asc(taskSheetRows.sortOrder));
  return rows.map(toSheetRow);
}

/** Rows of ONE task limited to members (scoped view). Empty members = []. */
export async function listSheetRowsByMembersDrizzle(
  taskId: string,
  memberIds: string[],
): Promise<TaskSheetRow[]> {
  if (memberIds.length === 0) return [];
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(taskSheetRows)
    .where(and(eq(taskSheetRows.taskId, taskId), inArray(taskSheetRows.memberId, memberIds)))
    .orderBy(asc(taskSheetRows.memberId), asc(taskSheetRows.date), asc(taskSheetRows.sortOrder));
  return rows.map(toSheetRow);
}

/** Rows of SEVERAL members on ONE date, every task (cross-task, no N+1). */
export async function listSheetRowsByMembersAndDateDrizzle(
  memberIds: string[],
  date: string,
): Promise<TaskSheetRow[]> {
  if (memberIds.length === 0) return [];
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(taskSheetRows)
    .where(and(eq(taskSheetRows.date, date), inArray(taskSheetRows.memberId, memberIds)))
    .orderBy(asc(taskSheetRows.memberId), asc(taskSheetRows.sortOrder));
  return rows.map(toSheetRow);
}

/** Rows of SEVERAL members on SEVERAL dates, every task (M6 batch). */
export async function listSheetRowsByMembersAndDatesDrizzle(
  memberIds: string[],
  dates: string[],
): Promise<TaskSheetRow[]> {
  if (memberIds.length === 0 || dates.length === 0) return [];
  const db = getDrizzleDb();
  const uniqDates = [...new Set(dates)];
  const rows = await db
    .select()
    .from(taskSheetRows)
    .where(and(inArray(taskSheetRows.date, uniqDates), inArray(taskSheetRows.memberId, memberIds)))
    .orderBy(asc(taskSheetRows.memberId), asc(taskSheetRows.date), asc(taskSheetRows.sortOrder));
  return rows.map(toSheetRow);
}

// ---------------------------------------------------------------------------
// Daily stats
// ---------------------------------------------------------------------------

export type DayStatTimeStats = {
  avgElapsedSeconds: number | null
  minElapsedSeconds: number | null
  maxElapsedSeconds: number | null
  rowsWithElapsed: number
};

export type DayStatGapStats = {
  totalGapSeconds: number
  maxGapSeconds: number
  gapCount: number
  coverageStart: string | null
  coverageEnd: string | null
  /** JSON array of {from, to, seconds} per gap — read by the PM modal. */
  gapWindowsJson?: string | null
};

export type DayStatInput = {
  taskId: string
  memberId: string
  date: string
  result: string
  count: number
  timeStats?: DayStatTimeStats
  gapStats?: DayStatGapStats
};

function dayStatValues(input: DayStatInput) {
  return {
    taskId: input.taskId,
    memberId: input.memberId,
    date: input.date,
    result: input.result,
    count: input.count,
    avgElapsedSeconds: input.timeStats?.avgElapsedSeconds ?? null,
    minElapsedSeconds: input.timeStats?.minElapsedSeconds ?? null,
    maxElapsedSeconds: input.timeStats?.maxElapsedSeconds ?? null,
    rowsWithElapsed: input.timeStats?.rowsWithElapsed ?? 0,
    totalGapSeconds: input.gapStats?.totalGapSeconds ?? 0,
    maxGapSeconds: input.gapStats?.maxGapSeconds ?? 0,
    gapCount: input.gapStats?.gapCount ?? 0,
    coverageStart: input.gapStats?.coverageStart ?? null,
    coverageEnd: input.gapStats?.coverageEnd ?? null,
    gapWindowsJson: input.gapStats?.gapWindowsJson ?? null,
  };
}

/**
 * The single column-by-column upsert statement, runnable on the shared client
 * (autocommit, for one stat) or inside a transaction (for a batch chunk).
 * Extracted so the batch path reuses the EXACT same statement, target and SET
 * list instead of a parallel copy that could drift.
 */
async function runDayStatUpsert(executor: DrizzleExecutor, input: DayStatInput): Promise<void> {
  const values = dayStatValues(input);
  await executor
    .insert(taskDailyStats)
    .values(values)
    .onConflictDoUpdate({
      target: [taskDailyStats.taskId, taskDailyStats.memberId, taskDailyStats.date, taskDailyStats.result],
      set: {
        count: values.count,
        avgElapsedSeconds: values.avgElapsedSeconds,
        minElapsedSeconds: values.minElapsedSeconds,
        maxElapsedSeconds: values.maxElapsedSeconds,
        rowsWithElapsed: values.rowsWithElapsed,
        totalGapSeconds: values.totalGapSeconds,
        maxGapSeconds: values.maxGapSeconds,
        gapCount: values.gapCount,
        coverageStart: values.coverageStart,
        coverageEnd: values.coverageEnd,
        gapWindowsJson: values.gapWindowsJson,
      },
    });
}

/** Absolute upsert: the sync recomputes full-day counts each run. */
export async function upsertDayStatDrizzle(
  taskId: string,
  memberId: string,
  date: string,
  result: string,
  count: number,
  timeStats?: {
    avgElapsedSeconds: number | null
    minElapsedSeconds: number | null
    maxElapsedSeconds: number | null
    rowsWithElapsed: number
  },
  gapStats?: {
    totalGapSeconds: number
    maxGapSeconds: number
    gapCount: number
    coverageStart: string | null
    coverageEnd: string | null
    gapWindowsJson?: string | null
  },
): Promise<void> {
  await runDayStatUpsert(getDrizzleDb(), { taskId, memberId, date, result, count, timeStats, gapStats });
}

/**
 * Batch upsert in chunks of 500 — one `db.transaction()` PER CHUNK, the exact
 * atomic unit of the libsql `client.batch(chunk, "write")` (each chunk commits
 * or none of it does; chunks are independent, as on libsql). Order is preserved
 * by running the chunk sequentially: the aggregate `done` row still overrides
 * the per-result rows exactly as in the libsql loop. A failure mid-chunk now
 * rolls the whole chunk back instead of leaving a half-applied prefix that no
 * reader could distinguish from a real result mix.
 */
export async function upsertDayStatsBatchDrizzle(inputs: DayStatInput[]): Promise<void> {
  if (inputs.length === 0) return;
  const db = getDrizzleDb();
  for (let i = 0; i < inputs.length; i += 500) {
    const chunk = inputs.slice(i, i + 500);
    await db.transaction(async (tx) => {
      for (const input of chunk) {
        await runDayStatUpsert(tx, input);
      }
    });
  }
}

/**
 * Minimal row for the per-initiative/user metrics (T6.1): only the `result =
 * 'done'` daily aggregates (M2.2), never a raw-row scan.
 */
export type { TaskDoneStatRow } from "./task-sheets";

/**
 * 'done' daily aggregates of ONE task (all dates, all members) — the input of
 * `refreshSheetInitiativeMetrics` (O4). ONE indexed query by
 * (task_id, result, date). Mirrors task-sheets.ts `listDoneStatsByTask`,
 * including its snake_case row shape (the metrics fold reads
 * `member_id`/`avg_elapsed_seconds`/`rows_with_elapsed`/`total_gap_seconds`
 * directly) and its NULL-vs-0 distinction on the elapsed columns.
 */
export async function listDoneStatsByTaskDrizzle(taskId: string): Promise<TaskDoneStatRow[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({
      memberId: taskDailyStats.memberId,
      date: taskDailyStats.date,
      count: taskDailyStats.count,
      avgElapsedSeconds: taskDailyStats.avgElapsedSeconds,
      rowsWithElapsed: taskDailyStats.rowsWithElapsed,
      totalGapSeconds: taskDailyStats.totalGapSeconds,
    })
    .from(taskDailyStats)
    .where(and(eq(taskDailyStats.taskId, taskId), eq(taskDailyStats.result, "done")))
    .orderBy(asc(taskDailyStats.memberId), asc(taskDailyStats.date));
  return rows.map((row) => ({
    member_id: row.memberId,
    date: row.date,
    count: Number(row.count),
    avg_elapsed_seconds:
      row.avgElapsedSeconds === null || row.avgElapsedSeconds === undefined
        ? null
        : Number(row.avgElapsedSeconds),
    rows_with_elapsed: Number(row.rowsWithElapsed ?? 0),
    total_gap_seconds: Number(row.totalGapSeconds ?? 0),
  }));
}

/**
 * 'done' daily aggregates of ONE member in the closed range, carrying the
 * task_id — the per-user view of /analytics. Mirrors task-sheets.ts
 * `listDoneStatsByMemberRange`, including the NULL-vs-0 distinction on
 * avg_elapsed_seconds and the Number() normalization of the counters.
 */
export async function listDoneStatsByMemberRangeDrizzle(
  memberId: string,
  desde: string,
  hasta: string,
): Promise<TaskDoneStatByMemberRow[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({
      taskId: taskDailyStats.taskId,
      memberId: taskDailyStats.memberId,
      date: taskDailyStats.date,
      count: taskDailyStats.count,
      avgElapsedSeconds: taskDailyStats.avgElapsedSeconds,
      rowsWithElapsed: taskDailyStats.rowsWithElapsed,
      totalGapSeconds: taskDailyStats.totalGapSeconds,
    })
    .from(taskDailyStats)
    .where(
      and(
        eq(taskDailyStats.memberId, memberId),
        eq(taskDailyStats.result, "done"),
        gte(taskDailyStats.date, desde),
        lte(taskDailyStats.date, hasta),
      ),
    )
    .orderBy(asc(taskDailyStats.taskId), asc(taskDailyStats.date));
  return rows.map((row) => ({
    task_id: row.taskId,
    member_id: row.memberId,
    date: row.date,
    count: Number(row.count),
    avg_elapsed_seconds:
      row.avgElapsedSeconds === null || row.avgElapsedSeconds === undefined
        ? null
        : Number(row.avgElapsedSeconds),
    rows_with_elapsed: Number(row.rowsWithElapsed ?? 0),
    total_gap_seconds: Number(row.totalGapSeconds ?? 0),
  }));
}

/**
 * Daily 'done' stats of EVERY task/member in a closed range, in the libsql
 * order (date, task, member). No member filter: this is the cross-initiative
 * read that `lib/services/exclusive-times.ts` uses.
 */
export async function listDoneStatsInRangeDrizzle(
  desde: string,
  hasta: string,
): Promise<TaskDoneStatByMemberRow[]> {
  const rows = await getDrizzleDb()
    .select({
      taskId: taskDailyStats.taskId,
      memberId: taskDailyStats.memberId,
      date: taskDailyStats.date,
      count: taskDailyStats.count,
      avgElapsedSeconds: taskDailyStats.avgElapsedSeconds,
      rowsWithElapsed: taskDailyStats.rowsWithElapsed,
      totalGapSeconds: taskDailyStats.totalGapSeconds,
    })
    .from(taskDailyStats)
    .where(
      and(
        eq(taskDailyStats.result, "done"),
        gte(taskDailyStats.date, desde),
        lte(taskDailyStats.date, hasta),
      ),
    )
    .orderBy(asc(taskDailyStats.date), asc(taskDailyStats.taskId), asc(taskDailyStats.memberId));
  return rows.map((row) => ({
    task_id: row.taskId,
    member_id: row.memberId,
    date: row.date,
    count: Number(row.count),
    avg_elapsed_seconds:
      row.avgElapsedSeconds === null || row.avgElapsedSeconds === undefined
        ? null
        : Number(row.avgElapsedSeconds),
    rows_with_elapsed: Number(row.rowsWithElapsed ?? 0),
    total_gap_seconds: Number(row.totalGapSeconds ?? 0),
  }));
}

/**
 * Daily coverage of ONE task (all members, all dates): the 'done' rows whose
 * (coverage_start, coverage_end) are BOTH present. Mirrors task-sheets.ts
 * `listSheetCoverageByTask`; the two columns are non-null by the WHERE, so the
 * schema's nullable text type is narrowed with an assertion.
 */
export async function listSheetCoverageByTaskDrizzle(taskId: string): Promise<TaskSheetCoverageRow[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({
      memberId: taskDailyStats.memberId,
      date: taskDailyStats.date,
      coverageStart: taskDailyStats.coverageStart,
      coverageEnd: taskDailyStats.coverageEnd,
    })
    .from(taskDailyStats)
    .where(
      and(
        eq(taskDailyStats.taskId, taskId),
        eq(taskDailyStats.result, "done"),
        isNotNull(taskDailyStats.coverageStart),
        isNotNull(taskDailyStats.coverageEnd),
      ),
    )
    .orderBy(asc(taskDailyStats.memberId), asc(taskDailyStats.date));
  return rows.map((row) => ({
    member_id: row.memberId,
    date: row.date,
    coverage_start: row.coverageStart as string,
    coverage_end: row.coverageEnd as string,
  }));
}

/**
 * Daily coverage of ONE member in the closed range, carrying the task_id —
 * the per-user view of /analytics. Mirrors task-sheets.ts
 * `listSheetCoverageByMemberRange`.
 */
export async function listSheetCoverageByMemberRangeDrizzle(
  memberId: string,
  desde: string,
  hasta: string,
): Promise<TaskSheetCoverageByMemberRow[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({
      taskId: taskDailyStats.taskId,
      memberId: taskDailyStats.memberId,
      date: taskDailyStats.date,
      coverageStart: taskDailyStats.coverageStart,
      coverageEnd: taskDailyStats.coverageEnd,
    })
    .from(taskDailyStats)
    .where(
      and(
        eq(taskDailyStats.memberId, memberId),
        eq(taskDailyStats.result, "done"),
        gte(taskDailyStats.date, desde),
        lte(taskDailyStats.date, hasta),
        isNotNull(taskDailyStats.coverageStart),
        isNotNull(taskDailyStats.coverageEnd),
      ),
    )
    .orderBy(asc(taskDailyStats.taskId), asc(taskDailyStats.date));
  return rows.map((row) => ({
    task_id: row.taskId,
    member_id: row.memberId,
    date: row.date,
    coverage_start: row.coverageStart as string,
    coverage_end: row.coverageEnd as string,
  }));
}

export async function listStatsInRangeDrizzle(
  taskId: string,
  memberIds: string[],
  startDate: string,
  endDate: string,
): Promise<TaskDayStat[]> {
  if (memberIds.length === 0) return [];
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(taskDailyStats)
    .where(
      and(
        eq(taskDailyStats.taskId, taskId),
        inArray(taskDailyStats.memberId, memberIds),
        gte(taskDailyStats.date, startDate),
        lte(taskDailyStats.date, endDate),
      ),
    )
    .orderBy(asc(taskDailyStats.date), asc(taskDailyStats.memberId), asc(taskDailyStats.result));
  return rows.map(toStat);
}

export async function listStatsAllTimeDrizzle(
  taskId: string,
  memberIds: string[],
): Promise<TaskDayStat[]> {
  if (memberIds.length === 0) return [];
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(taskDailyStats)
    .where(and(eq(taskDailyStats.taskId, taskId), inArray(taskDailyStats.memberId, memberIds)))
    .orderBy(asc(taskDailyStats.date), asc(taskDailyStats.memberId), asc(taskDailyStats.result));
  return rows.map(toStat);
}

/** Stats of ONE task on EXACT dates (derived-payload merge source). */
export async function listStatsByDatesDrizzle(taskId: string, dates: string[]): Promise<TaskDayStat[]> {
  if (dates.length === 0) return [];
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(taskDailyStats)
    .where(and(eq(taskDailyStats.taskId, taskId), inArray(taskDailyStats.date, dates)))
    .orderBy(asc(taskDailyStats.date), asc(taskDailyStats.memberId), asc(taskDailyStats.result));
  return rows.map(toStat);
}

// ---------------------------------------------------------------------------
// Derived sheet payload (the view never scans task_sheet_rows)
// ---------------------------------------------------------------------------

export type TaskSheetDerivedRow = {
  taskId: string
  payload: string
  gapThresholdSeconds: number
  computedAt: string
};

export async function getTaskSheetDerivedDrizzle(taskId: string): Promise<TaskSheetDerivedRow | undefined> {
  const db = getDrizzleDb();
  const rows = await db.select().from(taskSheetDerived).where(eq(taskSheetDerived.taskId, taskId));
  const row = rows[0];
  return row
    ? { taskId: row.taskId, payload: row.payload, gapThresholdSeconds: row.gapThresholdSeconds, computedAt: row.computedAt }
    : undefined;
}

/** Upsert of ONE task's derived payload (computedAt = the writing sync's stamp). */
export async function upsertTaskSheetDerivedDrizzle(
  taskId: string,
  payload: string,
  gapThresholdSeconds: number,
  computedAt: string,
): Promise<void> {
  const db = getDrizzleDb();
  await db
    .insert(taskSheetDerived)
    .values({ taskId, payload, gapThresholdSeconds, computedAt })
    .onConflictDoUpdate({
      target: taskSheetDerived.taskId,
      set: { payload, gapThresholdSeconds, computedAt },
    });
}

/**
 * Refreshes ONLY the freshness stamp after a successful byte-identical pull.
 * Mirrors task-sheets.ts `touchTaskSheetDerivedComputedAt`.
 *
 * WRITE with an optimistic-concurrency guard, and this one is genuinely safe on
 * Postgres WITHOUT extra arbitration, which is worth spelling out because the
 * libsql version looks like a read-then-write:
 *
 * - The libsql original sends ONE statement whose WHERE carries the guard
 *   (`EXISTS (SELECT 1 FROM tasks WHERE id = ? AND sheet_content_version = ?)`).
 *   There is no separate read, so nothing can interleave: on SQLite the
 *   statement is atomic, and on Postgres the EXISTS predicate is evaluated
 *   against the same snapshot that drives the UPDATE, under the row lock taken
 *   by that UPDATE. So the CAS stays a single statement here too.
 * - Expressing it as `UPDATE ... WHERE task_id = ? AND EXISTS (...)` keeps the
 *   guard in the same statement instead of resolving it in JS first, which WOULD
 *   be a check-then-write. A 0-row result simply means the content version moved
 *   (a concurrent sync rewrote the payload) and the stamp is correctly left
 *   alone — the caller's own CAS contract, unchanged.
 * - No `pg_advisory_xact_lock` is needed here: unlike the ingest claim, the
 *   guard is on the SAME row being written, so Postgres's row lock plus the
 *   statement-scoped predicate already arbitrate it. The advisory lock is the
 *   right tool only when the invariant spans DIFFERENT rows (the ingest lane).
 */
export async function touchTaskSheetDerivedComputedAtDrizzle(
  taskId: string,
  expectedContentVersion: number,
  computedAt: string,
): Promise<void> {
  const db = getDrizzleDb();
  await db
    .update(taskSheetDerived)
    .set({ computedAt })
    .where(
      and(
        eq(taskSheetDerived.taskId, taskId),
        sql`EXISTS (
          SELECT 1 FROM ${tasks}
          WHERE ${tasks.id} = ${taskId}
            AND ${tasks.sheetContentVersion} = ${expectedContentVersion}
        )`,
      ),
    );
}

// ---------------------------------------------------------------------------
// Task goals (per user)
// ---------------------------------------------------------------------------

export async function insertTaskGoalDrizzle(
  userId: string,
  input: {
    taskId: string
    name: string
    target: number
    type: TaskGoal["type"]
    memberIds?: string[]
    /** Fixed period (daily rollover); null = dynamic anchor. */
    startDate?: string
    endDate?: string
  },
): Promise<TaskGoal> {
  const db = getDrizzleDb();
  const id = randomUUID();
  const memberIds = input.memberIds && input.memberIds.length > 0 ? JSON.stringify(input.memberIds) : "[]";
  await db.insert(taskGoals).values({
    id,
    userId,
    taskId: input.taskId,
    name: input.name,
    target: input.target,
    type: input.type,
    status: "active",
    memberIds,
    startDate: input.startDate ?? null,
    endDate: input.endDate ?? null,
    createdAt: new Date().toISOString(),
  });
  const goal = await getTaskGoalDrizzle(userId, id);
  if (!goal) throw new Error(`Task goal ${id} could not be read after insert.`);
  return goal;
}

export async function listTaskGoalsDrizzle(userId: string): Promise<TaskGoal[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(taskGoals)
    .where(eq(taskGoals.userId, userId))
    .orderBy(asc(taskGoals.createdAt), asc(taskGoals.id));
  // Newest first, like the original (created_at DESC, id ASC).
  return rows
    .sort((a, b) => (a.createdAt === b.createdAt ? (a.id < b.id ? -1 : 1) : a.createdAt < b.createdAt ? 1 : -1))
    .map(toGoal);
}

/** Every active daily goal of EVERY tenant (cron rollover). */
export async function listAllActiveDailyGoalsDrizzle(): Promise<TaskGoal[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(taskGoals)
    .where(and(eq(taskGoals.type, "daily"), eq(taskGoals.status, "active")))
    .orderBy(asc(taskGoals.createdAt), asc(taskGoals.id));
  return rows.map(toGoal);
}

export async function getTaskGoalDrizzle(userId: string, id: string): Promise<TaskGoal | undefined> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(taskGoals)
    .where(and(eq(taskGoals.userId, userId), eq(taskGoals.id, id)));
  return rows[0] ? toGoal(rows[0]) : undefined;
}

export async function setTaskGoalStatusDrizzle(
  userId: string,
  id: string,
  status: TaskGoal["status"],
): Promise<TaskGoal | undefined> {
  const db = getDrizzleDb();
  await db
    .update(taskGoals)
    .set({ status })
    .where(and(eq(taskGoals.userId, userId), eq(taskGoals.id, id)));
  return getTaskGoalDrizzle(userId, id);
}

/** Archives the goal and SNAPSHOTS its period (rollover history stays put). */
export async function archiveTaskGoalWithPeriodDrizzle(
  userId: string,
  id: string,
  startDate: string,
  endDate: string,
): Promise<TaskGoal | undefined> {
  const db = getDrizzleDb();
  await db
    .update(taskGoals)
    .set({ status: "archived", startDate, endDate })
    .where(and(eq(taskGoals.userId, userId), eq(taskGoals.id, id)));
  return getTaskGoalDrizzle(userId, id);
}

/** Supervisor edit of a goal (name, target and/or members). */
export async function updateTaskGoalDrizzle(
  userId: string,
  id: string,
  patch: { name?: string; target?: number; memberIds?: string[] },
): Promise<TaskGoal | undefined> {
  const set: Partial<typeof taskGoals.$inferInsert> = {};
  if (patch.name !== undefined) set.name = patch.name;
  if (patch.target !== undefined) set.target = patch.target;
  if (patch.memberIds !== undefined) {
    set.memberIds = patch.memberIds.length > 0 ? JSON.stringify(patch.memberIds) : "[]";
  }
  if (Object.keys(set).length === 0) return getTaskGoalDrizzle(userId, id);
  const db = getDrizzleDb();
  await db
    .update(taskGoals)
    .set(set)
    .where(and(eq(taskGoals.userId, userId), eq(taskGoals.id, id)));
  return getTaskGoalDrizzle(userId, id);
}

export async function deleteTaskGoalDrizzle(userId: string, id: string): Promise<boolean> {
  const db = getDrizzleDb();
  const existing = await db
    .select({ id: taskGoals.id })
    .from(taskGoals)
    .where(and(eq(taskGoals.userId, userId), eq(taskGoals.id, id)));
  if (existing.length === 0) return false;
  await db.delete(taskGoals).where(and(eq(taskGoals.userId, userId), eq(taskGoals.id, id)));
  return true;
}

// ---------------------------------------------------------------------------
// Date anchoring + elapsed summary
// ---------------------------------------------------------------------------

/** Most recent stats date for the task + members. */
export async function getLatestStatDateDrizzle(
  taskId: string,
  memberIds: string[],
): Promise<string | null> {
  if (memberIds.length === 0) return null;
  const db = getDrizzleDb();
  const rows = await db
    .select({ value: max(taskDailyStats.date) })
    .from(taskDailyStats)
    .where(and(eq(taskDailyStats.taskId, taskId), inArray(taskDailyStats.memberId, memberIds)));
  return rows[0]?.value ?? null;
}

/** Global average elapsed time over "done" rows (task-item badge). */
export async function getTaskElapsedSummaryDrizzle(
  taskId: string,
  memberIds: string[],
): Promise<{ avgElapsedSeconds: number | null }> {
  if (memberIds.length === 0) return { avgElapsedSeconds: null };
  const db = getDrizzleDb();
  const rows = await db
    .select({ value: avg(taskDailyStats.avgElapsedSeconds) })
    .from(taskDailyStats)
    .where(
      and(
        eq(taskDailyStats.taskId, taskId),
        inArray(taskDailyStats.memberId, memberIds),
        eq(taskDailyStats.result, "done"),
        sql`${taskDailyStats.avgElapsedSeconds} IS NOT NULL`,
      ),
    );
  const raw = rows[0]?.value;
  const n = raw === null || raw === undefined ? null : Number(raw);
  return { avgElapsedSeconds: n ? Math.round(n) : null };
}

// ---------------------------------------------------------------------------
// First row of the day (persistent — survives sheet deletions)
// ---------------------------------------------------------------------------

export type TaskDayFirstRow = {
  taskId: string
  memberId: string
  date: string
  timestampStart: string
  timestampEnd: string
  elapsedSeconds: number | null
  result: string
  updatedAt: string
};

function toDayFirstRow(row: typeof taskDayFirstRows.$inferSelect): TaskDayFirstRow {
  return normalizeRowTimestamps({
    taskId: row.taskId,
    memberId: row.memberId,
    date: row.date,
    timestampStart: row.timestampStart,
    timestampEnd: row.timestampEnd,
    elapsedSeconds: row.elapsedSeconds,
    result: row.result,
    updatedAt: row.updatedAt,
  });
}

/**
 * UPSERT of the day's first timed row. NEVER deletes: once a (member, date)
 * has a recorded start, later syncs only replace it with an EARLIER start.
 */
export async function upsertTaskDayFirstRowDrizzle(
  taskId: string,
  memberId: string,
  date: string,
  row: { timestampStart: string; timestampEnd: string; elapsedSeconds: number | null; result: string },
): Promise<void> {
  const db = getDrizzleDb();
  const existing = await db
    .select()
    .from(taskDayFirstRows)
    .where(
      and(
        eq(taskDayFirstRows.taskId, taskId),
        eq(taskDayFirstRows.memberId, memberId),
        eq(taskDayFirstRows.date, date),
      ),
    );
  // Keep the EARLIEST recorded start; ignore later starts for the same day.
  if (existing[0] && existing[0].timestampStart <= row.timestampStart) return;

  await db
    .insert(taskDayFirstRows)
    .values({
      taskId,
      memberId,
      date,
      timestampStart: row.timestampStart,
      timestampEnd: row.timestampEnd,
      elapsedSeconds: row.elapsedSeconds,
      result: row.result,
      updatedAt: new Date().toISOString(),
    })
    .onConflictDoUpdate({
      target: [taskDayFirstRows.taskId, taskDayFirstRows.memberId, taskDayFirstRows.date],
      set: {
        timestampStart: row.timestampStart,
        timestampEnd: row.timestampEnd,
        elapsedSeconds: row.elapsedSeconds,
        result: row.result,
        updatedAt: new Date().toISOString(),
      },
    });
}

/** Persisted first rows of a task, for dates (or all when omitted). */
export async function listTaskDayFirstRowsDrizzle(
  taskId: string,
  dates?: string[],
): Promise<TaskDayFirstRow[]> {
  if (dates && dates.length === 0) return [];
  const db = getDrizzleDb();
  const base = db.select().from(taskDayFirstRows).orderBy(asc(taskDayFirstRows.date), asc(taskDayFirstRows.memberId));
  const rows = dates
    ? await base.where(and(eq(taskDayFirstRows.taskId, taskId), inArray(taskDayFirstRows.date, dates)))
    : await base.where(eq(taskDayFirstRows.taskId, taskId));
  return rows.map(toDayFirstRow);
}
