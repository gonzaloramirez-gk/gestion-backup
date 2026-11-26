/**
 * Apercibimientos repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/reprimands.ts: a disciplinary record keyed
 * by person (people.id), never a time_off row. The row is never deleted:
 * `deleted_at` takes it out of the lists and keeps `deleted_by`/`updated_at`
 * for audit (118).
 *
 * EQUIVALENCE NOTES:
 * - AUTHOR NAME. libsql joins `users` for `created_by_name`; the same LEFT JOIN
 *   runs here, so an erased user leaves the column null instead of erroring.
 * - AFFECTED ROWS. The conditional UPDATEs ask for `.returning({ id })` and a
 *   non-empty result is the `changes > 0` of libsql.
 * - TIMESTAMPS. `normalizeRowTimestamps` keeps the ISO shape the libsql client
 *   emits (`createdAt`/`updatedAt` reach the UI verbatim).
 */
import { randomUUID } from "node:crypto";

import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { profiles } from "../auth-custom-schema";
import { reprimands, users } from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import type { Reprimand } from "@/lib/domain";

export type NewReprimand = {
  /** GLOBAL person id (people.id). */
  personId: string;
  /** ISO date (YYYY-MM-DD). No end date. */
  date: string;
  note: string;
  /** users.id of whoever loads it (supervisor or PM). */
  createdBy?: string;
};

type ReprimandRowWithAuthor = {
  id: string;
  personId: string;
  date: string;
  note: string;
  createdBy: string | null;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string | null;
  deletedAt: string | null;
  deletedBy: string | null;
};

function toReprimand(row: ReprimandRowWithAuthor): Reprimand {
  const normalized = normalizeRowTimestamps(row);
  return {
    id: normalized.id,
    personId: normalized.personId,
    date: normalized.date,
    note: normalized.note,
    createdBy: normalized.createdBy ?? undefined,
    createdByName: normalized.createdByName ?? undefined,
    createdAt: normalized.createdAt,
    updatedAt: normalized.updatedAt ?? normalized.createdAt,
    deletedAt: normalized.deletedAt ?? undefined,
    deletedBy: normalized.deletedBy ?? undefined,
  };
}

/** Every read shares the same projection: row + author's username. */
const SELECT_REPRIMANDS = {
  id: reprimands.id,
  personId: reprimands.personId,
  date: reprimands.date,
  note: reprimands.note,
  createdBy: reprimands.createdBy,
  createdByName: sql<string | null>`coalesce(${profiles.email}, ${users.username})`,
  createdAt: reprimands.createdAt,
  updatedAt: reprimands.updatedAt,
  deletedAt: reprimands.deletedAt,
  deletedBy: reprimands.deletedBy,
};

function baseQuery() {
  return getDrizzleDb()
    .select(SELECT_REPRIMANDS)
    .from(reprimands)
    .leftJoin(users, eq(users.id, reprimands.createdBy))
    .leftJoin(profiles, eq(users.profileId, profiles.id));
}

export async function insertReprimandDrizzle(input: NewReprimand): Promise<Reprimand> {
  const id = randomUUID();
  const now = new Date().toISOString();
  const db = getDrizzleDb();
  await db.insert(reprimands).values({
    id,
    personId: input.personId,
    date: input.date,
    note: input.note,
    createdBy: input.createdBy ?? null,
    createdAt: now,
    updatedAt: now,
  });
  const rows = await baseQuery().where(eq(reprimands.id, id));
  const row = rows[0];
  if (!row) throw new Error(`Apercibimiento ${id} no se pudo leer después de insertar.`);
  return toReprimand(row);
}

/**
 * ACTIVE reprimands of N persons, newest first. One batched read (no N+1) for
 * the dynamic views.
 */
export async function listReprimandsByPersonIdsDrizzle(personIds: string[]): Promise<Reprimand[]> {
  const unique = [...new Set(personIds.filter(Boolean))];
  if (unique.length === 0) return [];
  const rows = await baseQuery()
    .where(and(inArray(reprimands.personId, unique), isNull(reprimands.deletedAt)))
    .orderBy(desc(reprimands.date), desc(reprimands.createdAt));
  return rows.map(toReprimand);
}

/** Active record by id (undefined when missing or soft-deleted). */
export async function getActiveReprimandByIdDrizzle(id: string): Promise<Reprimand | undefined> {
  const rows = await baseQuery().where(and(eq(reprimands.id, id), isNull(reprimands.deletedAt)));
  return rows[0] ? toReprimand(rows[0]) : undefined;
}

/**
 * Edits date and note of an active record. `created_at` is untouched and
 * `updated_at` moves to now. Undefined when missing or soft-deleted.
 */
export async function updateReprimandDrizzle(
  id: string,
  fields: { date: string; note: string },
): Promise<Reprimand | undefined> {
  const updated = await getDrizzleDb()
    .update(reprimands)
    .set({ date: fields.date, note: fields.note, updatedAt: new Date().toISOString() })
    .where(and(eq(reprimands.id, id), isNull(reprimands.deletedAt)))
    .returning({ id: reprimands.id });
  if (updated.length === 0) return undefined;
  return getActiveReprimandByIdDrizzle(id);
}

/** Soft delete: stamps `deleted_at`/`deleted_by`. False when already deleted. */
export async function softDeleteReprimandDrizzle(id: string, deletedBy?: string): Promise<boolean> {
  const now = new Date().toISOString();
  const deleted = await getDrizzleDb()
    .update(reprimands)
    .set({ deletedAt: now, deletedBy: deletedBy ?? null, updatedAt: now })
    .where(and(eq(reprimands.id, id), isNull(reprimands.deletedAt)))
    .returning({ id: reprimands.id });
  return deleted.length > 0;
}
