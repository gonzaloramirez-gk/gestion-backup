/**
 * Weekend guardias repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/weekend.ts: availability polls,
 * categorized reactions, real weekend assignments, quotas, manual
 * candidates, persisted drafts, weekend cells and the VPS sync queue. The
 * historic weekend_channels table stays untouched (single general channel).
 * Pure date helpers (addDays/isISODate) still come from the domain. The
 * libsql functions stay the live path — nothing here is called by production
 * code yet (see lib/db/driver.ts).
 */
import { randomUUID } from "node:crypto";

import { and, asc, count, desc, eq, gte, inArray, lte, max, ne, sql } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import {
  users,
  weekendAssignments,
  weekendDrafts,
  weekendManualCandidates,
  weekendPollReactions,
  weekendPolls,
  weekendQuotas,
  weekendSyncRequests,
} from "../drizzle-schema";
import type { WeekendDayChoice } from "../schema";
import { addDays, isISODate } from "../../domain/date";
import { parseAvailableDays } from "../../domain/weekend-availability";
import { normalizeRowTimestamps } from "./normalize-row";
import { getPersonsByIdsDrizzle } from "./people-drizzle";
import { normalizePostgresTimestamp } from "../postgres-raw";
import type {
  WeekendAssignment,
  WeekendAssignmentWithName,
  WeekendDraft,
  WeekendPoll,
  WeekendPollChannelCount,
  WeekendPollReaction,
  WeekendPollWithReactions,
  WeekendReactionInput,
  WeekendSyncKind,
  WeekendSyncRequest,
  WeekendSyncStatus,
} from "./weekend";

type PollRow = typeof weekendPolls.$inferSelect;
type ReactionRow = typeof weekendPollReactions.$inferSelect;
type AssignmentRow = typeof weekendAssignments.$inferSelect;
type DraftRow = typeof weekendDrafts.$inferSelect;
type SyncRow = typeof weekendSyncRequests.$inferSelect;

function toPoll(row: PollRow): WeekendPoll {
  return normalizeRowTimestamps({
    id: row.id,
    channelId: row.channelId,
    messageTs: row.messageTs,
    saturdayDate: row.saturdayDate,
    sundayDate: row.sundayDate,
    extraDate: row.extraDate ?? null,
    days: parsePollDays(row.daysJson),
    rawText: row.rawText,
    scannedAt: row.scannedAt,
  });
}

/** `days_json` → sorted ISO list; anything odd = [] (legacy polls). */
function parsePollDays(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((date): date is string => typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date))
      .sort();
  } catch {
    return [];
  }
}

function toReaction(row: ReactionRow): WeekendPollReaction {
  return normalizeRowTimestamps({
    id: row.id,
    pollId: row.pollId,
    slackUserId: row.slackUserId,
    personId: row.personId,
    dayChoice: row.dayChoice as WeekendPollReaction["dayChoice"],
    availableDays: parseAvailableDays(row.availableDays),
    conflict: row.conflict,
    createdAt: row.createdAt,
  });
}

function toAssignment(row: AssignmentRow): WeekendAssignment {
  return normalizeRowTimestamps({
    id: row.id,
    date: row.date,
    personId: row.personId,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    isOnDuty: Number(row.isOnDuty ?? 0) === 1,
  });
}

function toDraft(row: DraftRow): WeekendDraft {
  return normalizeRowTimestamps({
    weekendKey: row.weekendKey,
    saturdayDate: row.saturdayDate,
    sundayDate: row.sundayDate,
    payload: row.payload,
    updatedBy: row.updatedBy,
    updatedByName: row.updatedByName,
    updatedAt: row.updatedAt,
    version: Number(row.version ?? 0),
  });
}

function toSyncRequest(row: SyncRow): WeekendSyncRequest {
  return normalizeRowTimestamps({
    id: row.id,
    kind: row.kind as WeekendSyncKind,
    status: row.status as WeekendSyncRequest["status"],
    payload: row.payload,
    requestedBy: row.requestedBy,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    result: row.result,
  });
}

// ---------------------------------------------------------------------------
// Polls + reactions
// ---------------------------------------------------------------------------

/** Creates or refreshes the poll by (channel, message_ts); returns its id. */
export async function upsertWeekendPollDrizzle(input: {
  channelId: string
  messageTs: string
  saturdayDate: string | null
  sundayDate: string | null
  extraDate?: string | null
  /** Full ISO day list (migration 119). */
  days?: ReadonlyArray<string> | null
  rawText: string
}): Promise<string> {
  const db = getDrizzleDb();
  const now = new Date().toISOString();
  const daysJson =
    input.days && input.days.length > 0 ? JSON.stringify([...input.days].sort()) : null;
  const existing = await db
    .select({ id: weekendPolls.id })
    .from(weekendPolls)
    .where(and(eq(weekendPolls.channelId, input.channelId), eq(weekendPolls.messageTs, input.messageTs)));
  if (existing[0]) {
    await db
      .update(weekendPolls)
      .set({
        saturdayDate: input.saturdayDate,
        sundayDate: input.sundayDate,
        extraDate: input.extraDate ?? null,
        daysJson,
        rawText: input.rawText,
        scannedAt: now,
      })
      .where(eq(weekendPolls.id, existing[0].id));
    return existing[0].id;
  }
  const id = randomUUID();
  await db.insert(weekendPolls).values({
    id,
    channelId: input.channelId,
    messageTs: input.messageTs,
    saturdayDate: input.saturdayDate,
    sundayDate: input.sundayDate,
    extraDate: input.extraDate ?? null,
    daysJson,
    rawText: input.rawText,
    scannedAt: now,
  });
  return id;
}

export async function getWeekendPollDrizzle(
  channelId: string,
  messageTs: string,
): Promise<WeekendPoll | undefined> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(weekendPolls)
    .where(and(eq(weekendPolls.channelId, channelId), eq(weekendPolls.messageTs, messageTs)));
  return rows[0] ? toPoll(rows[0]) : undefined;
}

/** Recent polls, newest first; optional single-channel filter. */
export async function listWeekendPollsDrizzle(limit = 20, channelId?: string): Promise<WeekendPoll[]> {
  const db = getDrizzleDb();
  const base = db.select().from(weekendPolls);
  const rows = channelId
    ? await base
        .where(eq(weekendPolls.channelId, channelId))
        .orderBy(desc(weekendPolls.scannedAt), desc(weekendPolls.messageTs))
        .limit(limit)
    : await base.orderBy(desc(weekendPolls.scannedAt), desc(weekendPolls.messageTs)).limit(limit);
  return rows.map(toPoll);
}

/** Polls with grouped reactions (2 queries, no N+1). */
export async function listWeekendPollsWithReactionsDrizzle(
  limit = 20,
  channelId?: string,
): Promise<WeekendPollWithReactions[]> {
  const polls = await listWeekendPollsDrizzle(limit, channelId);
  if (polls.length === 0) return [];
  const db = getDrizzleDb();
  const ids = polls.map((p) => p.id);
  const rows = await db
    .select()
    .from(weekendPollReactions)
    .where(inArray(weekendPollReactions.pollId, ids))
    .orderBy(asc(weekendPollReactions.slackUserId));
  const byPoll = new Map<string, WeekendPollReaction[]>();
  for (const row of rows) {
    const reaction = toReaction(row);
    const list = byPoll.get(reaction.pollId) ?? [];
    list.push(reaction);
    byPoll.set(reaction.pollId, list);
  }
  return polls.map((poll) => ({ poll, reactions: byPoll.get(poll.id) ?? [] }));
}

/** Per-channel poll + reaction counts (purge dry-run source). */
export async function listWeekendPollChannelCountsDrizzle(): Promise<WeekendPollChannelCount[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({
      channelId: weekendPolls.channelId,
      reactions: count(weekendPollReactions.id),
    })
    .from(weekendPolls)
    .leftJoin(weekendPollReactions, eq(weekendPollReactions.pollId, weekendPolls.id))
    .groupBy(weekendPolls.channelId)
    .orderBy(asc(weekendPolls.channelId));
  // polls counts distinct polls (the join fans out); reactions counts rows.
  const distinct = await db
    .select({ channelId: weekendPolls.channelId, id: weekendPolls.id })
    .from(weekendPolls);
  const pollCount = new Map<string, number>();
  for (const row of distinct) pollCount.set(row.channelId, (pollCount.get(row.channelId) ?? 0) + 1);
  return rows
    .map((row) => ({
      channelId: row.channelId,
      polls: pollCount.get(row.channelId) ?? 0,
      reactions: Number(row.reactions),
    }))
    .sort((a, b) => b.polls - a.polls || (a.channelId < b.channelId ? -1 : 1));
}

/**
 * Deletes EVERY poll outside channelId + their reactions (reactions first:
 * the FK has no ON DELETE CASCADE). Empty target deletes nothing.
 */
export async function deleteWeekendPollsExceptDrizzle(
  channelId: string,
): Promise<{ polls: number; reactions: number }> {
  const target = channelId?.trim();
  if (!target) return { polls: 0, reactions: 0 };
  const db = getDrizzleDb();
  const otherPolls = await db
    .select({ id: weekendPolls.id })
    .from(weekendPolls)
    .where(ne(weekendPolls.channelId, target));
  const otherIds = otherPolls.map((r) => r.id);
  let reactions = 0;
  if (otherIds.length > 0) {
    const doomed = await db
      .select({ id: weekendPollReactions.id })
      .from(weekendPollReactions)
      .where(inArray(weekendPollReactions.pollId, otherIds));
    reactions = doomed.length;
    if (reactions > 0) {
      await db.delete(weekendPollReactions).where(inArray(weekendPollReactions.pollId, otherIds));
    }
  }
  const doomedPolls = otherIds.length;
  if (doomedPolls > 0) {
    await db.delete(weekendPolls).where(ne(weekendPolls.channelId, target));
  }
  return { polls: doomedPolls, reactions };
}

/** Editable dates after the scan (best-effort parse). */
export async function setWeekendPollDatesDrizzle(
  pollId: string,
  saturdayDate: string | null,
  sundayDate: string | null,
): Promise<void> {
  const db = getDrizzleDb();
  await db
    .update(weekendPolls)
    .set({ saturdayDate, sundayDate })
    .where(eq(weekendPolls.id, pollId));
}

/**
 * Replaces EVERY reaction of the poll (delete + insert). Pure-red-circle
 * (day_choice none) is never persisted. Returns the inserted count.
 */
export async function replaceWeekendPollReactionsDrizzle(
  pollId: string,
  reactions: WeekendReactionInput[],
): Promise<number> {
  const db = getDrizzleDb();
  await db.delete(weekendPollReactions).where(eq(weekendPollReactions.pollId, pollId));
  const now = new Date().toISOString();
  const persistable = reactions.filter((reaction) => reaction.dayChoice !== "none");
  for (const reaction of persistable) {
    await db.insert(weekendPollReactions).values({
      id: randomUUID(),
      pollId,
      slackUserId: reaction.slackUserId,
      personId: reaction.personId,
      dayChoice: reaction.dayChoice,
      availableDays:
        reaction.availableDays && reaction.availableDays.length > 0
          ? JSON.stringify(reaction.availableDays)
          : null,
      conflict: reaction.conflict,
      createdAt: now,
    });
  }
  return persistable.length;
}

/** Backfills NULL person_id of one slack user's saved reactions. */
export async function backfillWeekendReactionPersonDrizzle(
  slackUserId: string,
  personId: string,
): Promise<number> {
  const db = getDrizzleDb();
  const doomed = await db
    .select({ id: weekendPollReactions.id })
    .from(weekendPollReactions)
    .where(
      and(
        eq(weekendPollReactions.slackUserId, slackUserId),
        sql`${weekendPollReactions.personId} IS NULL`,
      ),
    );
  if (doomed.length === 0) return 0;
  await db
    .update(weekendPollReactions)
    .set({ personId })
    .where(
      and(
        eq(weekendPollReactions.slackUserId, slackUserId),
        sql`${weekendPollReactions.personId} IS NULL`,
      ),
    );
  return doomed.length;
}

/** Reverts the backfill when a manual link is removed. */
export async function clearWeekendReactionPersonDrizzle(
  slackUserId: string,
  personId: string,
): Promise<number> {
  const db = getDrizzleDb();
  const doomed = await db
    .select({ id: weekendPollReactions.id })
    .from(weekendPollReactions)
    .where(
      and(
        eq(weekendPollReactions.slackUserId, slackUserId),
        eq(weekendPollReactions.personId, personId),
      ),
    );
  if (doomed.length === 0) return 0;
  await db
    .update(weekendPollReactions)
    .set({ personId: null })
    .where(
      and(
        eq(weekendPollReactions.slackUserId, slackUserId),
        eq(weekendPollReactions.personId, personId),
      ),
    );
  return doomed.length;
}

/** Weekly scan watermark: any saved poll with scanned_at >= iso? */
export async function hasWeekendScanSinceDrizzle(iso: string): Promise<boolean> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ id: weekendPolls.id })
    .from(weekendPolls)
    .where(gte(weekendPolls.scannedAt, iso))
    .limit(1);
  return rows.length > 0;
}

// ---------------------------------------------------------------------------
// Real weekend assignments
// ---------------------------------------------------------------------------

/** Marks who worked a date; re-marking the same (date, person) is a no-op. */
export async function upsertWeekendAssignmentDrizzle(
  date: string,
  personId: string,
  createdBy: string | null,
  isOnDuty = false,
): Promise<void> {
  const db = getDrizzleDb();
  const now = new Date().toISOString();
  await db
    .insert(weekendAssignments)
    .values({
      id: randomUUID(),
      date,
      personId,
      createdBy,
      createdAt: now,
      isOnDuty: isOnDuty ? 1 : 0,
    })
    .onConflictDoNothing({ target: [weekendAssignments.date, weekendAssignments.personId] });
}

/** Toggles on-duty on an EXISTING assignment. True when the row existed. */
export async function setWeekendOnDutyDrizzle(
  date: string,
  personId: string,
  onDuty: boolean,
): Promise<boolean> {
  const db = getDrizzleDb();
  const existing = await db
    .select({ id: weekendAssignments.id })
    .from(weekendAssignments)
    .where(and(eq(weekendAssignments.date, date), eq(weekendAssignments.personId, personId)));
  if (existing.length === 0) return false;
  await db
    .update(weekendAssignments)
    .set({ isOnDuty: onDuty ? 1 : 0 })
    .where(and(eq(weekendAssignments.date, date), eq(weekendAssignments.personId, personId)));
  return true;
}

export async function deleteWeekendAssignmentDrizzle(date: string, personId: string): Promise<void> {
  const db = getDrizzleDb();
  await db
    .delete(weekendAssignments)
    .where(and(eq(weekendAssignments.date, date), eq(weekendAssignments.personId, personId)));
}

/** Deletes EVERY assignment of a date — used by the /guardias save (replace-all). */
export async function deleteWeekendAssignmentsForDateDrizzle(date: string): Promise<void> {
  const db = getDrizzleDb();
  await db.delete(weekendAssignments).where(eq(weekendAssignments.date, date));
}

/** Assignments inside an inclusive ISO range, ordered by date. */
export async function getWeekendAssignmentsInRangeDrizzle(
  startDate: string,
  endDate: string,
): Promise<WeekendAssignment[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(weekendAssignments)
    .where(and(gte(weekendAssignments.date, startDate), lte(weekendAssignments.date, endDate)))
    .orderBy(asc(weekendAssignments.date), asc(weekendAssignments.personId));
  return rows.map(toAssignment);
}

/**
 * Assignments of a range with people.display_name (fallback to personId when
 * the person has no row) and the `isOnDuty` flag (migration 060). READ-ONLY:
 * feeds the "Ver anteriores" history of /guardias, never writes. No
 * assignments → []. Mirrors weekend.ts `getWeekendAssignmentsWithNamesInRange`.
 */
export async function getWeekendAssignmentsWithNamesInRangeDrizzle(
  startDate: string,
  endDate: string,
): Promise<WeekendAssignmentWithName[]> {
  const assignments = await getWeekendAssignmentsInRangeDrizzle(startDate, endDate);
  if (assignments.length === 0) return [];
  const ids = [...new Set(assignments.map((row) => row.personId))];
  const people = await getPersonsByIdsDrizzle(ids);
  const nameById = new Map(people.map((person) => [person.id, person.displayName]));
  return assignments.map((row) => ({
    date: row.date,
    personId: row.personId,
    displayName: nameById.get(row.personId) ?? row.personId,
    isOnDuty: row.isOnDuty,
  }));
}

/** Who worked each day of the weekend BEFORE referenceDate (Saturday vs Sunday). */
export async function getWorkedLastWeekendByDayDrizzle(
  referenceDate: string,
): Promise<{ saturday: Set<string>; sunday: Set<string> }> {
  if (!isISODate(referenceDate)) return { saturday: new Set(), sunday: new Set() };
  const [year, month, day] = referenceDate.split("-").map(Number);
  const weekday = new Date(year, month - 1, day).getDay();
  const daysSinceSaturday = ((weekday + 1) % 7) || 7;
  const saturday = addDays(referenceDate, -daysSinceSaturday);
  const sunday = addDays(saturday, 1);
  const assignments = await getWeekendAssignmentsInRangeDrizzle(saturday, sunday);
  const saturdaySet = new Set<string>();
  const sundaySet = new Set<string>();
  for (const assignment of assignments) {
    if (assignment.date === saturday) saturdaySet.add(assignment.personId);
    else if (assignment.date === sunday) sundaySet.add(assignment.personId);
  }
  return { saturday: saturdaySet, sunday: sundaySet };
}

/** Who worked the weekend BEFORE referenceDate (Saturday + Sunday). */
export async function getWorkedLastWeekendDrizzle(referenceDate: string): Promise<Set<string>> {
  const { saturday, sunday } = await getWorkedLastWeekendByDayDrizzle(referenceDate);
  return new Set([...saturday, ...sunday]);
}

/** One person's guardia history: ISO dates assigned, newest first. */
export async function getGuardHistoryDrizzle(personId: string, limit = 10): Promise<string[]> {
  const trimmed = personId.trim();
  if (!trimmed) return [];
  const safeLimit = Math.max(1, Math.min(30, Number.isFinite(limit) ? Math.round(limit) : 10));
  const db = getDrizzleDb();
  const rows = await db
    .select({ date: weekendAssignments.date })
    .from(weekendAssignments)
    .where(eq(weekendAssignments.personId, trimmed))
    .orderBy(desc(weekendAssignments.date))
    .limit(safeLimit);
  return rows.map((row) => row.date);
}

// ---------------------------------------------------------------------------
// Quotas per date
// ---------------------------------------------------------------------------

export async function upsertWeekendQuotaDrizzle(date: string, slots: number): Promise<void> {
  const db = getDrizzleDb();
  await db
    .insert(weekendQuotas)
    .values({ date, slots })
    .onConflictDoUpdate({ target: weekendQuotas.date, set: { slots } });
}

/** Quota for the date; undefined = no row (UI default). */
export async function getWeekendQuotaDrizzle(date: string): Promise<number | undefined> {
  const db = getDrizzleDb();
  const rows = await db.select().from(weekendQuotas).where(eq(weekendQuotas.date, date));
  return rows[0] ? rows[0].slots : undefined;
}

export async function deleteWeekendQuotaDrizzle(date: string): Promise<void> {
  const db = getDrizzleDb();
  await db.delete(weekendQuotas).where(eq(weekendQuotas.date, date));
}

// ---------------------------------------------------------------------------
// Manual candidates (guardias without Slack)
// ---------------------------------------------------------------------------

export async function addManualCandidateDrizzle(
  celula: string,
  personId: string,
  choice: WeekendDayChoice,
  createdBy: string | null,
): Promise<void> {
  const db = getDrizzleDb();
  await db
    .insert(weekendManualCandidates)
    .values({
      id: randomUUID(),
      celula,
      personId,
      dayChoice: choice,
      createdBy,
      createdAt: new Date().toISOString(),
    })
    .onConflictDoUpdate({
      target: [weekendManualCandidates.celula, weekendManualCandidates.personId],
      set: { dayChoice: choice, createdBy, createdAt: new Date().toISOString() },
    });
}

export async function deleteManualCandidateDrizzle(celula: string, personId: string): Promise<void> {
  const db = getDrizzleDb();
  await db
    .delete(weekendManualCandidates)
    .where(and(eq(weekendManualCandidates.celula, celula), eq(weekendManualCandidates.personId, personId)));
}

/** Deletes EVERY manual candidate (all cells). Weekly lifecycle cleanup. */
export async function deleteAllManualCandidatesDrizzle(): Promise<void> {
  const db = getDrizzleDb();
  await db.delete(weekendManualCandidates);
}

export async function listManualCandidatesDrizzle(
  celula?: string,
): Promise<Array<{ id: string; celula: string; personId: string; choice: WeekendDayChoice }>> {
  const db = getDrizzleDb();
  const base = db.select().from(weekendManualCandidates).orderBy(asc(weekendManualCandidates.createdAt));
  const rows = celula ? await base.where(eq(weekendManualCandidates.celula, celula)) : await base;
  return rows.map((row) => ({
    id: row.id,
    celula: row.celula,
    personId: row.personId,
    choice: row.dayChoice as WeekendDayChoice,
  }));
}

// ---------------------------------------------------------------------------
// Persisted draft (survives reload, cleared on Save)
// ---------------------------------------------------------------------------

/** Newest draft of the weekend (undefined = none). */
export async function getWeekendDraftDrizzle(weekendKey: string): Promise<WeekendDraft | undefined> {
  const db = getDrizzleDb();
  const rows = await db.select().from(weekendDrafts).where(eq(weekendDrafts.weekendKey, weekendKey));
  return rows[0] ? toDraft(rows[0]) : undefined;
}

/** Saves the draft (upsert by weekend, monotonic version). No real assignments touched. */
export async function upsertWeekendDraftDrizzle(input: {
  weekendKey: string
  saturdayDate: string
  sundayDate: string
  payload: string
  updatedBy: string | null
  updatedByName: string | null
}): Promise<void> {
  const db = getDrizzleDb();
  const now = new Date().toISOString();
  const existing = await db
    .select({ version: weekendDrafts.version })
    .from(weekendDrafts)
    .where(eq(weekendDrafts.weekendKey, input.weekendKey));
  const nextVersion = Number(existing[0]?.version ?? 0) + 1;
  await db
    .insert(weekendDrafts)
    .values({
      weekendKey: input.weekendKey,
      saturdayDate: input.saturdayDate,
      sundayDate: input.sundayDate,
      payload: input.payload,
      updatedBy: input.updatedBy,
      updatedByName: input.updatedByName,
      updatedAt: now,
      version: nextVersion,
    })
    .onConflictDoUpdate({
      target: weekendDrafts.weekendKey,
      set: {
        saturdayDate: input.saturdayDate,
        sundayDate: input.sundayDate,
        payload: input.payload,
        updatedBy: input.updatedBy,
        updatedByName: input.updatedByName,
        updatedAt: now,
        version: sql`${weekendDrafts.version} + 1`,
      },
    });
}

/** Clears the weekend draft (on Save). */
export async function clearWeekendDraftDrizzle(weekendKey: string): Promise<void> {
  const db = getDrizzleDb();
  await db.delete(weekendDrafts).where(eq(weekendDrafts.weekendKey, weekendKey));
}

// ---------------------------------------------------------------------------
// Real system cells
// ---------------------------------------------------------------------------

function normalizeCelulaName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * Every real system cell: union of users.celula (canonical master) and
 * weekend_manual_candidates, ES-sorted, deduplicated. Best-effort per
 * source — one failing source never breaks the list.
 */
export async function listAllWeekendCelulasDrizzle(): Promise<string[]> {
  const db = getDrizzleDb();
  const found = new Map<string, string>();
  const add = (value: unknown) => {
    const name = normalizeCelulaName(value);
    if (!name) return;
    const key = name.toLowerCase();
    if (!found.has(key)) found.set(key, name);
  };
  try {
    const rows = await db.selectDistinct({ celula: users.celula }).from(users);
    for (const row of rows) add(row.celula);
  } catch {
    // No users master, keep going with the rest.
  }
  try {
    const rows = await db
      .selectDistinct({ celula: weekendManualCandidates.celula })
      .from(weekendManualCandidates);
    for (const row of rows) add(row.celula);
  } catch {
    // No manual table, keep going.
  }
  return [...found.values()].sort((a, b) => a.localeCompare(b, "es"));
}

// ---------------------------------------------------------------------------
// Sync queue for the VPS worker (Vercel never calls Slack)
// ---------------------------------------------------------------------------

/** Latest scan persisted by the worker (MAX scanned_at) — null without polls. */
export async function getLastWeekendScanAtDrizzle(): Promise<string | null> {
  const db = getDrizzleDb();
  const rows = await db.select({ last: max(weekendPolls.scannedAt) }).from(weekendPolls);
  const last = rows[0]?.last ?? null;
  return last ? normalizePostgresTimestamp(last) : null;
}

/** UI state for Vercel: worker's last sync + pending request. */
export async function getWeekendSyncStatusDrizzle(): Promise<WeekendSyncStatus> {
  const lastScannedAt = await getLastWeekendScanAtDrizzle();
  const db = getDrizzleDb();
  const rows = await db
    .select({ n: count(), last: max(weekendSyncRequests.createdAt) })
    .from(weekendSyncRequests)
    .where(inArray(weekendSyncRequests.status, ["pending", "running"]));
  const pendingCount = Number(rows[0]?.n ?? 0);
  const pendingCreatedAt = rows[0]?.last ? normalizePostgresTimestamp(rows[0].last) : null;
  return {
    lastScannedAt,
    pending: pendingCount > 0,
    pendingCreatedAt,
    pendingCount,
  };
}

/** Queues a scan request (idempotent: returns the pending/running one). */
export async function requestWeekendScanDrizzle(requestedBy: string | null): Promise<WeekendSyncRequest> {
  const db = getDrizzleDb();
  const existing = await db
    .select()
    .from(weekendSyncRequests)
    .where(
      and(
        eq(weekendSyncRequests.kind, "scan"),
        inArray(weekendSyncRequests.status, ["pending", "running"]),
      ),
    )
    .orderBy(asc(weekendSyncRequests.createdAt))
    .limit(1);
  if (existing[0]) return toSyncRequest(existing[0]);
  const now = new Date().toISOString();
  const id = randomUUID();
  await db.insert(weekendSyncRequests).values({
    id,
    kind: "scan",
    status: "pending",
    payload: "{}",
    requestedBy,
    createdAt: now,
    startedAt: null,
    finishedAt: null,
    result: null,
  });
  const rows = await db.select().from(weekendSyncRequests).where(eq(weekendSyncRequests.id, id));
  if (!rows[0]) throw new Error("No se pudo encolar el pedido de sync");
  return toSyncRequest(rows[0]);
}

/** Queues a poll publication (the worker runs chat.postMessage). */
export async function requestWeekendPostDrizzle(
  input: { channelId: string; text: string; saturdayDate: string; sundayDate: string },
  requestedBy: string | null,
): Promise<WeekendSyncRequest> {
  const db = getDrizzleDb();
  const now = new Date().toISOString();
  const id = randomUUID();
  await db.insert(weekendSyncRequests).values({
    id,
    kind: "post",
    status: "pending",
    payload: JSON.stringify(input),
    requestedBy,
    createdAt: now,
    startedAt: null,
    finishedAt: null,
    result: null,
  });
  const rows = await db.select().from(weekendSyncRequests).where(eq(weekendSyncRequests.id, id));
  if (!rows[0]) throw new Error("No se pudo encolar la publicación");
  return toSyncRequest(rows[0]);
}

/**
 * Claims the oldest pending request (the worker marks it running).
 *
 * Ownership is the RESULT OF THE CONDITIONAL UPDATE, not a re-read — the same
 * decision the ingest claim makes (`ingest-jobs-drizzle.ts:claimOldestEligibleDrizzle`:
 * "the conditional UPDATE is the ownership decision"). Two concurrent
 * invocations may both SELECT the same oldest `pending` row; only the one whose
 * `UPDATE ... WHERE status = 'pending'` matches a row gets it back through
 * `RETURNING`. The loser matches 0 rows and gets `undefined` instead of
 * re-reading the row the winner just moved to `running` and believing it owns
 * it (that re-read was the defect: both callers processed and published the
 * same request).
 *
 * A single caller is unchanged: the oldest `pending` row is transitioned and
 * returned with the same shape as before.
 */
export async function claimNextWeekendSyncRequestDrizzle(): Promise<WeekendSyncRequest | undefined> {
  const db = getDrizzleDb();
  const next = await db
    .select()
    .from(weekendSyncRequests)
    .where(eq(weekendSyncRequests.status, "pending"))
    .orderBy(asc(weekendSyncRequests.createdAt))
    .limit(1);
  const row = next[0];
  if (!row) return undefined;
  const now = new Date().toISOString();
  const claimed = await db
    .update(weekendSyncRequests)
    .set({ status: "running", startedAt: now })
    .where(and(eq(weekendSyncRequests.id, row.id), eq(weekendSyncRequests.status, "pending")))
    .returning();
  // 0 rows returned means a concurrent invocation won this request; returning
  // the winner's row here would hand it to two owners.
  if (!claimed[0]) return undefined;
  return toSyncRequest(claimed[0]);
}

/** Marks the request done/error with an informative result. */
export async function completeWeekendSyncRequestDrizzle(
  id: string,
  ok: boolean,
  result: string,
): Promise<void> {
  const db = getDrizzleDb();
  await db
    .update(weekendSyncRequests)
    .set({ status: ok ? "done" : "error", finishedAt: new Date().toISOString(), result: result.slice(0, 500) })
    .where(eq(weekendSyncRequests.id, id));
}
