/**
 * Users repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/users.ts (supervisors/tenants). Two
 * deliberate differences: no React `cache()` around getUserByIdDrizzle (this
 * module is also imported from one-off scripts where the render memo makes
 * no sense), and COLLATE NOCASE becomes LOWER() comparisons / ordering. The
 * libsql functions stay the live path — nothing here is called by production
 * code yet (see lib/db/driver.ts).
 */
import { and, asc, count, eq, sql } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { members, users } from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import type { User } from "@/lib/domain";
import { todayISO } from "@/lib/domain/date";
import type { NewUser, SupervisorOverview } from "./users";

function toUser(row: typeof users.$inferSelect): User {
  return normalizeRowTimestamps({
    id: row.id,
    username: row.username,
    role: row.role as User["role"],
    celula: row.celula,
    slackEmail: row.slackEmail ?? null,
    createdAt: row.createdAt,
  });
}

export async function getUserByIdDrizzle(id: string): Promise<User | undefined> {
  const db = getDrizzleDb();
  const rows = await db.select().from(users).where(eq(users.id, id));
  return rows[0] ? toUser(rows[0]) : undefined;
}

/** Full row including the password hash (auth only — never leak to UI). */
export async function getUserByUsernameDrizzle(
  username: string,
): Promise<(typeof users.$inferSelect & { passwordHash: string }) | undefined> {
  const db = getDrizzleDb();
  const rows = await db.select().from(users).where(eq(users.username, username));
  // The auth path reads created_at on the returned row; keep the libsql shape.
  return rows[0] ? normalizeRowTimestamps(rows[0]) : undefined;
}

export async function insertUserDrizzle(input: NewUser): Promise<User> {
  const db = getDrizzleDb();
  await db
    .insert(users)
    .values({ id: input.id, username: input.username, passwordHash: input.passwordHash, createdAt: todayISO() });
  const user = await getUserByIdDrizzle(input.id);
  if (!user) throw new Error(`User ${input.id} could not be read after insert.`);
  return user;
}

export async function updatePasswordDrizzle(id: string, newHash: string): Promise<boolean> {
  const db = getDrizzleDb();
  const existing = await db.select({ id: users.id }).from(users).where(eq(users.id, id));
  if (existing.length === 0) return false;
  await db.update(users).set({ passwordHash: newHash }).where(eq(users.id, id));
  return true;
}

/** Cell name for the current supervisor (null clears it). */
export async function updateCelulaDrizzle(id: string, celula: string | null): Promise<boolean> {
  const db = getDrizzleDb();
  const existing = await db.select({ id: users.id }).from(users).where(eq(users.id, id));
  if (existing.length === 0) return false;
  await db.update(users).set({ celula }).where(eq(users.id, id));
  return true;
}

/**
 * Corporate supervisor email for Slack DMs. Null clears it. NOT unique: test
 * instances may share one Slack account.
 */
export async function updateSlackEmailDrizzle(id: string, email: string | null): Promise<boolean> {
  const db = getDrizzleDb();
  const existing = await db.select({ id: users.id }).from(users).where(eq(users.id, id));
  if (existing.length === 0) return false;
  await db.update(users).set({ slackEmail: email }).where(eq(users.id, id));
  return true;
}

/**
 * Cross-tenant listing for the PM: every supervisor with cell name and
 * roster size. Intentionally NOT filtered by user_id — only callable behind
 * requirePm().
 */
export async function listSupervisorsForPmDrizzle(): Promise<SupervisorOverview[]> {
  const db = getDrizzleDb();
  const supervisors = await db
    .select()
    .from(users)
    .where(eq(users.role, "supervisor"))
    .orderBy(sql`lower(${users.username})`);
  const result: SupervisorOverview[] = [];
  for (const supervisor of supervisors) {
    const memberCount = await db
      .select({ n: count() })
      .from(members)
      .where(eq(members.userId, supervisor.id));
    const activeMemberCount = await db
      .select({ n: count() })
      .from(members)
      .where(and(eq(members.userId, supervisor.id), eq(members.status, "active")));
    result.push({
      id: supervisor.id,
      username: supervisor.username,
      celula: supervisor.celula,
      createdAt: supervisor.createdAt,
      memberCount: Number(memberCount[0]?.n ?? 0),
      activeMemberCount: Number(activeMemberCount[0]?.n ?? 0),
    });
  }
  return result;
}

/** Supervisors whose cell matches — notification routing by cell. */
export async function listSupervisorsByCelulaDrizzle(celula: string | null): Promise<User[]> {
  if (!celula) return [];
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(users)
    .where(and(eq(users.role, "supervisor"), eq(users.celula, celula)))
    .orderBy(sql`lower(${users.username})`);
  return rows.map(toUser);
}

/** Every user of a role (to apply prefs to role targets). */
export async function listUsersByRoleDrizzle(role: "supervisor" | "pm"): Promise<User[]> {
  const db = getDrizzleDb();
  const rows = await db.select().from(users).where(eq(users.role, role)).orderBy(asc(users.username));
  return rows.map(toUser);
}

/**
 * Preloaded guardia board roster: supervisors + PMs. Best-effort: a failing
 * role degrades to [] instead of breaking the render.
 */
export async function listGuardiasPreloadedUsersDrizzle(): Promise<User[]> {
  const [supervisors, pms] = await Promise.all([
    listUsersByRoleDrizzle("supervisor").catch(() => []),
    listUsersByRoleDrizzle("pm").catch(() => []),
  ]);
  return [...supervisors, ...pms];
}
