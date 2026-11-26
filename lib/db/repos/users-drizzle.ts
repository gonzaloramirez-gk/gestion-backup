/**
 * Users repository — Drizzle (Supabase Postgres).
 *
 * Identity comes from the platform's `auth_custom.profiles` (joined by
 * `users.profile_id`); the local row keeps only the tracker's own data:
 * `celula`, `slack_email` (override), the password (transition) and
 * `role_override`. The join is a LEFT JOIN with a local fallback so the code
 * works before the backfill and for the local/libsql path (which never
 * imports this module).
 *
 * The tracker never writes to `profiles`: alta/baja/rol are owned by the
 * other platform. A soft-deleted profile (`deleted_at`) blocks login and is
 * excluded from every list.
 */
import { and, count, eq, isNull, or, sql } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { profiles } from "../auth-custom-schema";
import { members, users } from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import type { User } from "@/lib/domain";
import { todayISO } from "@/lib/domain/date";
import type { NewUser, SupervisorOverview } from "./users";

type ProfileRow = typeof profiles.$inferSelect;
type UserJoinRow = { user: typeof users.$inferSelect; profile: ProfileRow | null };

/** Una fila con profile borrado lógicamente no cuenta como identidad. */
function identityOf(row: UserJoinRow): ProfileRow | null {
  return row.profile && row.profile.deletedAt === null ? row.profile : null;
}

/** Rol efectivo: override local > profile > columna legacy. */
function roleOf(row: UserJoinRow): string {
  return row.user.roleOverride ?? identityOf(row)?.role ?? row.user.role;
}

function toUser(row: UserJoinRow): User {
  const identity = identityOf(row);
  return normalizeRowTimestamps({
    id: row.user.id,
    username: identity?.email ?? row.user.username,
    role: roleOf(row) as User["role"],
    celula: row.user.celula,
    slackEmail: row.user.slackEmail ?? identity?.email ?? null,
    createdAt: identity?.createdAt ?? row.user.createdAt,
  });
}

/** SELECT base con la identidad de la plataforma. */
function userSelect(db: ReturnType<typeof getDrizzleDb>) {
  return db
    .select({ user: users, profile: profiles })
    .from(users)
    .leftJoin(profiles, eq(users.profileId, profiles.id));
}

export async function getUserByIdDrizzle(id: string): Promise<User | undefined> {
  const db = getDrizzleDb();
  const rows = await userSelect(db).where(eq(users.id, id));
  const row = rows[0];
  if (!row) return undefined;
  if (row.profile && row.profile.deletedAt !== null) return undefined;
  return toUser(row);
}

/** Full row including the password hash (auth only — never leak to UI). */
export async function getUserByUsernameDrizzle(
  username: string,
): Promise<(typeof users.$inferSelect & { passwordHash: string }) | undefined> {
  const db = getDrizzleDb();
  const rows = await userSelect(db).where(
    or(
      // Fallback legacy SOLO para filas sin profile: cuando hay identidad de
      // plataforma, el username local no es un identificador alternativo.
      // LOWER() mantiene la paridad NOCASE del camino libsql.
      and(isNull(users.profileId), sql`lower(${users.username}) = lower(${username})`),
      sql`lower(${profiles.email}) = lower(${username})`,
      sql`lower(${profiles.username}) = lower(${username})`,
    ),
  );
  const row = rows[0];
  if (!row) return undefined;
  if (row.profile && row.profile.deletedAt !== null) return undefined;
  const identity = identityOf(row);
  // The auth facade expects the legacy snake_case shape; keep it and expose
  // the platform identity (email/role) so the login and password flows use
  // the same keys as the UI.
  return normalizeRowTimestamps({
    ...row.user,
    username: identity?.email ?? row.user.username,
    role: roleOf(row),
    slackEmail: row.user.slackEmail ?? identity?.email ?? null,
    createdAt: identity?.createdAt ?? row.user.createdAt,
  });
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

/** Condición de rol efectivo (override > profile > legacy). */
function effectiveRoleIs(role: "supervisor" | "pm") {
  return sql`coalesce(${users.roleOverride}, ${profiles.role}, ${users.role}) = ${role}`;
}

/** Un profile soft-deleted no aparece; una fila sin profile (legacy) sí. */
function activeIdentity() {
  return or(isNull(profiles.id), isNull(profiles.deletedAt));
}

/**
 * Cross-tenant listing for the PM: every supervisor with cell name and
 * roster size. Intentionally NOT filtered by user_id — only callable behind
 * requirePm().
 */
export async function listSupervisorsForPmDrizzle(): Promise<SupervisorOverview[]> {
  const db = getDrizzleDb();
  const rows = await userSelect(db)
    .where(and(effectiveRoleIs("supervisor"), activeIdentity()))
    .orderBy(sql`lower(coalesce(${profiles.email}, ${users.username}))`);
  const result: SupervisorOverview[] = [];
  for (const row of rows) {
    const supervisor = toUser(row);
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
  const rows = await userSelect(db)
    .where(and(effectiveRoleIs("supervisor"), eq(users.celula, celula), activeIdentity()))
    .orderBy(sql`lower(coalesce(${profiles.email}, ${users.username}))`);
  return rows.map(toUser);
}

/** Every user of a role (to apply prefs to role targets). */
export async function listUsersByRoleDrizzle(role: "supervisor" | "pm"): Promise<User[]> {
  const db = getDrizzleDb();
  const rows = await userSelect(db)
    .where(and(effectiveRoleIs(role), activeIdentity()))
    .orderBy(sql`lower(coalesce(${profiles.email}, ${users.username}))`);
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
