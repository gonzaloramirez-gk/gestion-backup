/**
 * Task bank repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/task-bank.ts: scoped CRUD for daily
 * tasks (shared vs private). Scope guards stay in the WHERE clauses exactly
 * like VISIBLE_WHERE. The libsql functions stay the live path — nothing here
 * is called by production code yet (see lib/db/driver.ts).
 */
import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, inArray, or } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { taskAssignments, taskBank, taskOpenEvents } from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import type { BankTask, MoveDirection, NewBankTask, UpdateBankTaskInput } from "./task-bank";

type BankRow = typeof taskBank.$inferSelect;

function toBankTask(row: BankRow): BankTask {
  return normalizeRowTimestamps({
    id: row.id,
    title: row.title,
    link: row.link,
    description: row.description,
    scope: row.scope as BankTask["scope"],
    position: row.position,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

/** Shared tasks OR own private ones — the acting supervisor's visible bank, ordered. */
async function visibleBank(userId: string): Promise<BankRow[]> {
  const db = getDrizzleDb();
  return db
    .select()
    .from(taskBank)
    .where(or(eq(taskBank.scope, "shared"), eq(taskBank.createdBy, userId)))
    .orderBy(asc(taskBank.position), desc(taskBank.createdAt), asc(taskBank.id));
}

/** Every task the supervisor can see: shared + their own private ones. */
export async function listVisibleBankTasksDrizzle(userId: string): Promise<BankTask[]> {
  return (await visibleBank(userId)).map(toBankTask);
}

/**
 * Swaps the target task's position with its immediate neighbor in the
 * acting supervisor's visible bank. Densifies legacy ties once, then swaps.
 */
export async function moveBankTaskDrizzle(
  userId: string,
  taskId: string,
  direction: MoveDirection,
): Promise<void> {
  const db = getDrizzleDb();
  const ordered = await visibleBank(userId);
  const index = ordered.findIndex((r) => r.id === taskId);
  if (index === -1) return;
  const neighborIndex = direction === "up" ? index - 1 : index + 1;
  if (neighborIndex < 0 || neighborIndex >= ordered.length) return;

  const target = ordered[index];
  const neighbor = ordered[neighborIndex];
  const now = new Date().toISOString();

  let positions = ordered.map((r) => r.position);
  if (target.position === neighbor.position) {
    positions = ordered.map((_, i) => i + 1);
    for (let i = 0; i < ordered.length; i++) {
      await db
        .update(taskBank)
        .set({ position: positions[i], updatedAt: now })
        .where(eq(taskBank.id, ordered[i].id));
    }
  }

  const targetPos = positions[index];
  const neighborPos = positions[neighborIndex];
  await db.update(taskBank).set({ position: neighborPos, updatedAt: now }).where(eq(taskBank.id, target.id));
  await db.update(taskBank).set({ position: targetPos, updatedAt: now }).where(eq(taskBank.id, neighbor.id));
}

/** Scoped single-task read — undefined for tasks the user cannot see. */
export async function getVisibleBankTaskDrizzle(
  userId: string,
  id: string,
): Promise<BankTask | undefined> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(taskBank)
    .where(
      and(eq(taskBank.id, id), or(eq(taskBank.scope, "shared"), eq(taskBank.createdBy, userId))),
    );
  return rows[0] ? toBankTask(rows[0]) : undefined;
}

export async function createBankTaskDrizzle(userId: string, input: NewBankTask): Promise<BankTask> {
  const db = getDrizzleDb();
  const id = randomUUID();
  const now = new Date().toISOString();
  await db.insert(taskBank).values({
    id,
    title: input.title.trim(),
    link: input.link.trim(),
    description: input.description?.trim() || null,
    scope: input.scope,
    createdBy: userId,
    createdAt: now,
    updatedAt: now,
    position: 0,
  });
  const rows = await db.select().from(taskBank).where(eq(taskBank.id, id));
  if (!rows[0]) throw new Error(`Bank task ${id} could not be read after insert.`);
  return toBankTask(rows[0]);
}

/** Scoped update. Undefined when missing or not editable by the actor. */
export async function updateBankTaskDrizzle(
  userId: string,
  id: string,
  patch: UpdateBankTaskInput,
): Promise<BankTask | undefined> {
  const set: Partial<typeof taskBank.$inferInsert> = {};
  if (patch.title !== undefined) set.title = patch.title.trim();
  if (patch.link !== undefined) set.link = patch.link.trim();
  if (patch.description !== undefined) set.description = patch.description?.trim() || null;
  if (patch.scope !== undefined) set.scope = patch.scope;
  if (Object.keys(set).length === 0) return getVisibleBankTaskDrizzle(userId, id);
  set.updatedAt = new Date().toISOString();
  const db = getDrizzleDb();
  // Scoped UPDATE with the real rowcount (rowsAffected === 0 -> undefined),
  // exactly like the original: a preceding SELECT is TOCTOU and could return
  // a row that was deleted between the read and the write.
  const updated = await db
    .update(taskBank)
    .set(set)
    .where(
      and(eq(taskBank.id, id), or(eq(taskBank.scope, "shared"), eq(taskBank.createdBy, userId))),
    )
    .returning();
  return updated[0] ? toBankTask(updated[0]) : undefined;
}

/** Scoped delete, cascading assignments + open events. False when not visible. */
export async function deleteBankTaskDrizzle(userId: string, id: string): Promise<boolean> {
  const visible = await getVisibleBankTaskDrizzle(userId, id);
  if (!visible) return false;
  const db = getDrizzleDb();
  const assignmentIds = await db
    .select({ id: taskAssignments.id })
    .from(taskAssignments)
    .where(eq(taskAssignments.taskId, id));
  if (assignmentIds.length > 0) {
    const ids = assignmentIds.map((r) => r.id);
    await db.delete(taskOpenEvents).where(inArray(taskOpenEvents.assignmentId, ids));
  }
  await db.delete(taskAssignments).where(eq(taskAssignments.taskId, id));
  await db.delete(taskBank).where(eq(taskBank.id, id));
  return true;
}
