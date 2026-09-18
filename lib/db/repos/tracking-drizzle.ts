/**
 * Tracking repository (core) — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/tracking.ts: follow-up records, linked
 * tasks and per-area evaluations. Validation (rating ranges, ISO dates,
 * known areas) is kept identical. The libsql functions stay the live path —
 * nothing here is called by production code yet (see lib/db/driver.ts).
 */
import { randomUUID } from "node:crypto";

import { and, asc, eq, inArray } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { trackingEvaluations, trackingRecords, trackingTasks } from "../drizzle-schema";
import type { TrackingEvaluation, TrackingRecord, TrackingTask } from "@/lib/domain";
import { EVALUATION_AREAS } from "@/lib/domain/tracking";
import { isISODate, todayISO } from "@/lib/domain/date";
import type {
  NewTrackingEvaluation,
  NewTrackingRecord,
  NewTrackingTask,
  TrackingEvaluationWithRecord,
  UpdateTrackingRecord,
} from "./tracking";
import { nextSequenceDrizzle } from "./sequence-drizzle";
import { normalizeRowTimestamps } from "./normalize-row";

function toRecord(row: typeof trackingRecords.$inferSelect): TrackingRecord {
  return normalizeRowTimestamps({
    id: row.id,
    memberId: row.memberId,
    rating: row.rating,
    contentHtml: row.contentHtml,
    recordDate: row.recordDate,
    createdAt: row.createdAt,
    createdSequence: row.createdSequence,
    updatedAt: row.updatedAt ?? undefined,
  });
}

function toTask(row: typeof trackingTasks.$inferSelect): TrackingTask {
  return {
    id: row.id,
    recordId: row.recordId,
    title: row.title,
    description: row.description ?? undefined,
    progress: row.progress,
    createdAt: dateOnly(row.createdAt),
  };
}

/**
 * Date-only bridge for tracking_tasks.created_at: the original stores
 * `todayISO()` ("YYYY-MM-DD") in SQLite TEXT; the migration wrote it as UTC
 * midnight. Reading takes the UTC date component and writing pins date-only
 * inputs to UTC midnight, preserving the same calendar day under ART.
 */
function dateOnly(value: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value);
  return match ? match[1] : value;
}

function toUtcMidnight(value: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00.000Z` : value;
}

function toEvaluation(row: typeof trackingEvaluations.$inferSelect): TrackingEvaluationWithRecord {
  const evaluation: TrackingEvaluation = {
    areaId: row.areaId as TrackingEvaluation["areaId"],
    score: row.score,
    maxScore: row.maxScore,
    weight: row.weight,
  };
  return { ...evaluation, recordId: row.recordId };
}

export async function listTrackingRecordsDrizzle(userId: string): Promise<TrackingRecord[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(trackingRecords)
    .where(eq(trackingRecords.userId, userId))
    .orderBy(asc(trackingRecords.createdAt));
  // Same newest-first order as the original (created_at DESC, sequence DESC, id DESC).
  return rows
    .sort((a, b) => {
      if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
      if (a.createdSequence !== b.createdSequence) return b.createdSequence - a.createdSequence;
      return a.id < b.id ? 1 : -1;
    })
    .map(toRecord);
}

export async function listTrackingByMemberDrizzle(
  userId: string,
  memberId: string,
): Promise<TrackingRecord[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(trackingRecords)
    .where(and(eq(trackingRecords.userId, userId), eq(trackingRecords.memberId, memberId)));
  return rows
    .sort((a, b) => {
      if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
      if (a.createdSequence !== b.createdSequence) return b.createdSequence - a.createdSequence;
      return a.id < b.id ? 1 : -1;
    })
    .map(toRecord);
}

export async function getTrackingByIdDrizzle(
  userId: string,
  id: string,
): Promise<TrackingRecord | undefined> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(trackingRecords)
    .where(and(eq(trackingRecords.userId, userId), eq(trackingRecords.id, id)));
  return rows[0] ? toRecord(rows[0]) : undefined;
}

export async function insertTrackingRecordDrizzle(
  userId: string,
  input: NewTrackingRecord,
): Promise<TrackingRecord> {
  if (input.rating !== null && (!Number.isInteger(input.rating) || input.rating < 1 || input.rating > 5)) {
    throw new RangeError("Rating must be an integer between 1 and 5, or null.");
  }
  if (input.recordDate !== undefined && !isISODate(input.recordDate)) {
    throw new RangeError("Record date must use the YYYY-MM-DD format.");
  }
  const db = getDrizzleDb();
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  const recordDate = input.recordDate ?? todayISO();
  const createdSequence = await nextSequenceDrizzle("tracking_records");
  await db.insert(trackingRecords).values({
    id,
    userId,
    memberId: input.memberId,
    rating: input.rating,
    contentHtml: input.contentHtml,
    recordDate,
    createdAt,
    createdSequence,
    updatedAt: null,
  });
  const row = await getTrackingByIdDrizzle(userId, id);
  if (!row) throw new Error(`Tracking record ${id} could not be read after insert.`);
  return row;
}

export async function updateTrackingRecordDrizzle(
  userId: string,
  id: string,
  patch: UpdateTrackingRecord,
): Promise<TrackingRecord | undefined> {
  const set: Partial<typeof trackingRecords.$inferInsert> = {};
  if (patch.rating !== undefined) {
    if (patch.rating !== null && (!Number.isInteger(patch.rating) || patch.rating < 1 || patch.rating > 5)) {
      throw new RangeError("Rating must be an integer between 1 and 5, or null.");
    }
    set.rating = patch.rating;
  }
  if (patch.contentHtml !== undefined) set.contentHtml = patch.contentHtml;
  if (patch.recordDate !== undefined) {
    if (!isISODate(patch.recordDate)) throw new RangeError("Record date must use the YYYY-MM-DD format.");
    set.recordDate = patch.recordDate;
  }
  if (Object.keys(set).length === 0) return getTrackingByIdDrizzle(userId, id);
  set.updatedAt = new Date().toISOString();
  const db = getDrizzleDb();
  await db
    .update(trackingRecords)
    .set(set)
    .where(and(eq(trackingRecords.userId, userId), eq(trackingRecords.id, id)));
  return getTrackingByIdDrizzle(userId, id);
}

export async function deleteTrackingRecordDrizzle(userId: string, id: string): Promise<boolean> {
  const db = getDrizzleDb();
  const existing = await db
    .select({ id: trackingRecords.id })
    .from(trackingRecords)
    .where(and(eq(trackingRecords.userId, userId), eq(trackingRecords.id, id)));
  if (existing.length === 0) return false;
  await db
    .delete(trackingRecords)
    .where(and(eq(trackingRecords.userId, userId), eq(trackingRecords.id, id)));
  return true;
}

export async function listTrackingTasksByRecordsDrizzle(
  userId: string,
  recordIds: string[],
): Promise<TrackingTask[]> {
  if (recordIds.length === 0) return [];
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(trackingTasks)
    .where(and(eq(trackingTasks.userId, userId), inArray(trackingTasks.recordId, recordIds)))
    .orderBy(asc(trackingTasks.createdAt), asc(trackingTasks.id));
  return rows.map(toTask);
}

export async function insertTrackingTaskDrizzle(
  userId: string,
  recordId: string,
  input: NewTrackingTask,
): Promise<TrackingTask> {
  if (!input.title.trim()) throw new RangeError("Task title is required.");
  const progress = input.progress ?? 0;
  if (!Number.isFinite(progress) || progress < 0 || progress > 100) {
    throw new RangeError("Progress must be between 0 and 100.");
  }
  const db = getDrizzleDb();
  const id = randomUUID();
  const createdAt = todayISO();
  await db.insert(trackingTasks).values({
    id,
    userId,
    recordId,
    title: input.title.trim(),
    description: input.description?.trim() || null,
    progress: Math.round(progress),
    createdAt: toUtcMidnight(createdAt),
  });
  const rows = await db
    .select()
    .from(trackingTasks)
    .where(and(eq(trackingTasks.userId, userId), eq(trackingTasks.id, id)));
  if (!rows[0]) throw new Error(`Tracking task ${id} could not be read after insert.`);
  return toTask(rows[0]);
}

export async function deleteTrackingTaskDrizzle(userId: string, id: string): Promise<boolean> {
  const db = getDrizzleDb();
  const existing = await db
    .select({ id: trackingTasks.id })
    .from(trackingTasks)
    .where(and(eq(trackingTasks.userId, userId), eq(trackingTasks.id, id)));
  if (existing.length === 0) return false;
  await db
    .delete(trackingTasks)
    .where(and(eq(trackingTasks.userId, userId), eq(trackingTasks.id, id)));
  return true;
}

export async function listEvaluationsByRecordsDrizzle(
  userId: string,
  recordIds: string[],
): Promise<TrackingEvaluationWithRecord[]> {
  if (recordIds.length === 0) return [];
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(trackingEvaluations)
    .where(and(eq(trackingEvaluations.userId, userId), inArray(trackingEvaluations.recordId, recordIds)))
    .orderBy(asc(trackingEvaluations.areaId), asc(trackingEvaluations.id));
  return rows.map(toEvaluation);
}

export async function replaceTrackingEvaluationsDrizzle(
  userId: string,
  recordId: string,
  items: NewTrackingEvaluation[],
): Promise<void> {
  const db = getDrizzleDb();
  await db
    .delete(trackingEvaluations)
    .where(and(eq(trackingEvaluations.userId, userId), eq(trackingEvaluations.recordId, recordId)));
  if (items.length === 0) return;
  const createdAt = new Date().toISOString();
  for (const item of items) {
    if (!Number.isInteger(item.score) || item.score < 1 || item.score > 5) {
      throw new RangeError("Evaluation score must be an integer between 1 and 5.");
    }
    if (!EVALUATION_AREAS.some((area) => area.id === item.areaId)) {
      throw new RangeError("Unknown evaluation area.");
    }
    await db.insert(trackingEvaluations).values({
      id: randomUUID(),
      userId,
      recordId,
      areaId: item.areaId,
      score: item.score,
      maxScore: item.maxScore ?? 5,
      weight: item.weight ?? 1,
      createdAt,
    });
  }
}
