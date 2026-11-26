/**
 * Task assignments repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/task-assignments.ts: per-person per-day
 * links, idempotent on (task, person, date). The position subselect becomes
 * a read-then-write (MAX(position) + 1 per person+date) that runs inside a
 * transaction holding a per-(person, date) advisory lock, because Postgres at
 * READ COMMITTED does not serialize the read and the write like SQLite's single
 * writer did. NOCASE ordering becomes LOWER(). The libsql functions stay the
 * live path — nothing here is called by production code yet (see
 * lib/db/driver.ts).
 */
import { randomUUID } from "node:crypto";

import { and, asc, eq, gte, lte, max, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { getDrizzleDb } from "../drizzle";
import { profiles } from "../auth-custom-schema";
import { people, taskAssignments, taskBank, taskOpenEvents, users } from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import type {
  AssignManyResult,
  AssignmentActivityRow,
  AssignmentInput,
  AssignmentWithDetails,
} from "./task-assignments";

/** The Drizzle transaction handle, inferred from the shared client. */
type DrizzleTx = Parameters<Parameters<ReturnType<typeof getDrizzleDb>["transaction"]>[0]>[0];

/**
 * Lock-key namespace for the assignment position sequence. Its own seed keeps
 * this family disjoint from the other advisory-lock domains (vacations 8101,
 * supervisor-vacations 8202, ingest-jobs 8301, employee-warnings 8401,
 * sheet-day-time 8501, gap-excess-buckets 8601, initiative-metrics 8701).
 */
const ASSIGNMENT_SCOPE_LOCK_SEED = 8801;

/**
 * Serializes the position sequence of ONE (person, date).
 *
 * WHY: libsql computes `MAX(position)+1` INSIDE the INSERT, so its single writer
 * makes the read and the write one atomic step. Postgres needs two statements,
 * and at READ COMMITTED two concurrent assignments of the same person+date read
 * the same maximum and persist the SAME position — the table's unique
 * (task, person, date) does not cover position, so nothing else arbitrates it.
 * The granularity is (person, date): assignments for different people or days
 * touch disjoint sequences. Transaction-scoped: COMMIT/ROLLBACK releases it.
 */
async function lockAssignmentScope(tx: DrizzleTx, personId: string, assignDate: string): Promise<void> {
  // JSON.stringify keeps the two variable-length fields unambiguous: no person
  // id or date can concatenate into another pair's string.
  const key = `task-assignments:${JSON.stringify([personId, assignDate])}`;
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, ${ASSIGNMENT_SCOPE_LOCK_SEED}))`,
  );
}

/**
 * Inserts many assignments, skipping existing (task, person, date) triples.
 * Returns created/skipped counts plus per-person inserts (for side effects —
 * a skipped triple must never notify).
 */
export async function assignManyDrizzle(inputs: AssignmentInput[]): Promise<AssignManyResult> {
  const db = getDrizzleDb();
  let assigned = 0;
  let skipped = 0;
  const byPerson: Record<string, number> = {};
  for (const input of inputs) {
    // The MAX(position) read and the INSERT must be one atomic unit, or two
    // concurrent assignments of the same (person, date) persist the same
    // position. The lock is the first statement, before the read it depends on.
    const created = await db.transaction(async (tx) => {
      await lockAssignmentScope(tx, input.personId, input.assignDate);
      const top = await tx
        .select({ value: max(taskAssignments.position) })
        .from(taskAssignments)
        .where(
          and(
            eq(taskAssignments.personId, input.personId),
            eq(taskAssignments.assignDate, input.assignDate),
          ),
        );
      const id = randomUUID();
      // The real rowcount decides assigned vs skipped: onConflictDoNothing
      // returns zero rows for an existing triple. A skipped triple must never
      // be reported as assigned (the caller may notify on assigned > 0).
      const inserted = await tx
        .insert(taskAssignments)
        .values({
          id,
          taskId: input.taskId,
          personId: input.personId,
          assignDate: input.assignDate,
          assignedBy: input.assignedBy,
          linkSnapshot: input.linkSnapshot,
          position: Number(top[0]?.value ?? 0) + 1,
          createdAt: new Date().toISOString(),
        })
        .onConflictDoNothing({
          target: [taskAssignments.taskId, taskAssignments.personId, taskAssignments.assignDate],
        })
        .returning({ id: taskAssignments.id });
      return inserted.length > 0;
    });
    if (created) {
      assigned += 1;
      byPerson[input.personId] = (byPerson[input.personId] ?? 0) + 1;
    } else {
      skipped += 1;
    }
  }
  return { assigned, skipped, byPerson };
}

/** Assignments in [desde, hasta] with bank + person + assigner (PM activity view). */
export async function listByRangeDrizzle(desde: string, hasta: string): Promise<AssignmentActivityRow[]> {
  const db = getDrizzleDb();
  const personProfile = alias(profiles, "person_profile");
  const assignerProfile = alias(profiles, "assigner_profile");
  const rows = await db
    .select({
      id: taskAssignments.id,
      taskId: taskAssignments.taskId,
      personId: taskAssignments.personId,
      assignDate: taskAssignments.assignDate,
      assignedBy: taskAssignments.assignedBy,
      linkSnapshot: taskAssignments.linkSnapshot,
      position: taskAssignments.position,
      createdAt: taskAssignments.createdAt,
      taskTitle: taskBank.title,
      taskLink: taskBank.link,
      taskDescription: taskBank.description,
      taskScope: taskBank.scope,
      personDisplayName: sql<string>`coalesce(${personProfile.fullName}, ${people.displayName})`,
      personName: people.canonicalName,
      assignedByUsername: sql<string | null>`coalesce(${assignerProfile.email}, ${users.username})`,
      assignedByCelula: users.celula,
    })
    .from(taskAssignments)
    .innerJoin(taskBank, eq(taskBank.id, taskAssignments.taskId))
    .innerJoin(people, eq(people.id, taskAssignments.personId))
    .leftJoin(personProfile, eq(people.profileId, personProfile.id))
    .leftJoin(users, eq(users.id, taskAssignments.assignedBy))
    .leftJoin(assignerProfile, eq(users.profileId, assignerProfile.id))
    .where(and(gte(taskAssignments.assignDate, desde), lte(taskAssignments.assignDate, hasta)))
    .orderBy(
      asc(taskAssignments.assignDate),
      asc(taskAssignments.createdAt),
      sql`lower(${taskBank.title})`,
    );
  return rows.map((row) => normalizeRowTimestamps(row));
}

/** Every assignment of a date, with bank + person details (supervisor summary). */
export async function listByDateDrizzle(assignDate: string): Promise<AssignmentWithDetails[]> {
  const db = getDrizzleDb();
  const personProfile = alias(profiles, "person_profile");
  const assignerProfile = alias(profiles, "assigner_profile");
  const rows = await db
    .select({
      id: taskAssignments.id,
      taskId: taskAssignments.taskId,
      personId: taskAssignments.personId,
      assignDate: taskAssignments.assignDate,
      assignedBy: taskAssignments.assignedBy,
      linkSnapshot: taskAssignments.linkSnapshot,
      position: taskAssignments.position,
      createdAt: taskAssignments.createdAt,
      taskTitle: taskBank.title,
      taskLink: taskBank.link,
      taskDescription: taskBank.description,
      taskScope: taskBank.scope,
      personDisplayName: sql<string>`coalesce(${personProfile.fullName}, ${people.displayName})`,
      personName: people.canonicalName,
      assignedByUsername: sql<string | null>`coalesce(${assignerProfile.email}, ${users.username})`,
    })
    .from(taskAssignments)
    .innerJoin(taskBank, eq(taskBank.id, taskAssignments.taskId))
    .innerJoin(people, eq(people.id, taskAssignments.personId))
    .leftJoin(personProfile, eq(people.profileId, personProfile.id))
    .leftJoin(users, eq(users.id, taskAssignments.assignedBy))
    .leftJoin(assignerProfile, eq(users.profileId, assignerProfile.id))
    .where(eq(taskAssignments.assignDate, assignDate))
    .orderBy(
      sql`lower(coalesce(${personProfile.fullName}, ${people.displayName}))`,
      asc(taskAssignments.position),
      sql`lower(${taskBank.title})`,
    );
  return rows.map((row) => normalizeRowTimestamps(row));
}

/** Removes one assignment (open events cascade). False when missing. */
export async function unassignDrizzle(assignmentId: string): Promise<boolean> {
  const db = getDrizzleDb();
  const existing = await db
    .select({ id: taskAssignments.id })
    .from(taskAssignments)
    .where(eq(taskAssignments.id, assignmentId));
  if (existing.length === 0) return false;
  await db.delete(taskOpenEvents).where(eq(taskOpenEvents.assignmentId, assignmentId));
  await db.delete(taskAssignments).where(eq(taskAssignments.id, assignmentId));
  return true;
}

/** One person's assignments for a day — the user view. */
export async function listForPersonOnDateDrizzle(
  personId: string,
  assignDate: string,
): Promise<AssignmentWithDetails[]> {
  const db = getDrizzleDb();
  const personProfile = alias(profiles, "person_profile");
  const rows = await db
    .select({
      id: taskAssignments.id,
      taskId: taskAssignments.taskId,
      personId: taskAssignments.personId,
      assignDate: taskAssignments.assignDate,
      assignedBy: taskAssignments.assignedBy,
      linkSnapshot: taskAssignments.linkSnapshot,
      position: taskAssignments.position,
      createdAt: taskAssignments.createdAt,
      taskTitle: taskBank.title,
      taskLink: taskBank.link,
      taskDescription: taskBank.description,
      taskScope: taskBank.scope,
      personDisplayName: sql<string>`coalesce(${personProfile.fullName}, ${people.displayName})`,
      personName: people.canonicalName,
    })
    .from(taskAssignments)
    .innerJoin(taskBank, eq(taskBank.id, taskAssignments.taskId))
    .innerJoin(people, eq(people.id, taskAssignments.personId))
    .leftJoin(personProfile, eq(people.profileId, personProfile.id))
    .where(and(eq(taskAssignments.personId, personId), eq(taskAssignments.assignDate, assignDate)))
    .orderBy(
      asc(taskAssignments.position),
      asc(taskAssignments.createdAt),
      sql`lower(${taskBank.title})`,
    );
  return rows.map((row) => normalizeRowTimestamps({ ...row, assignedByUsername: null }));
}

/**
 * Reorders one assignment within a person+date (dense-ifies legacy position
 * 0 rows to 1..N, then swaps one slot). Returns the updated ordered list.
 */
export async function movePersonAssignmentDrizzle(
  personId: string,
  assignDate: string,
  assignmentId: string,
  direction: "up" | "down",
): Promise<AssignmentWithDetails[]> {
  const db = getDrizzleDb();
  const current = await listForPersonOnDateDrizzle(personId, assignDate);
  if (current.length < 2) return current;

  for (let i = 0; i < current.length; i++) {
    await db
      .update(taskAssignments)
      .set({ position: i + 1 })
      .where(eq(taskAssignments.id, current[i].id));
  }

  const index = current.findIndex((row) => row.id === assignmentId);
  if (index === -1) return current;

  let swapWith = -1;
  if (direction === "up" && index > 0) swapWith = index - 1;
  else if (direction === "down" && index < current.length - 1) swapWith = index + 1;
  if (swapWith === -1) return current;

  const target = current[index];
  const neighbor = current[swapWith];
  await db.update(taskAssignments).set({ position: swapWith + 1 }).where(eq(taskAssignments.id, target.id));
  await db.update(taskAssignments).set({ position: index + 1 }).where(eq(taskAssignments.id, neighbor.id));

  return listForPersonOnDateDrizzle(personId, assignDate);
}
