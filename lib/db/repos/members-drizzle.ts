/**
 * Members repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/members.ts: tenant members + global
 * person auto-match (recluster by normalized name, homonym-safe). SQLite LIKE
 * (case-insensitive for ASCII) becomes drizzle ilike(), COLLATE NOCASE
 * becomes LOWER(). The libsql
 * functions stay the live path — nothing here is called by production code
 * yet (see lib/db/driver.ts).
 */
import { randomUUID } from "node:crypto";

import { and, asc, eq, ilike, inArray, or, sql } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { profiles } from "../auth-custom-schema";
import { members, people, users } from "../drizzle-schema";
import type { MemberStatus } from "@/lib/domain";
import { normalizePersonName } from "@/lib/domain/person";
import type { GlobalMember, MemberInput, StoredMember } from "./members";

type MemberWithPicture = typeof members.$inferSelect & { picture: string | null };

/** Foto visible: profiles.avatar_url manda, people.picture es el fallback. */
const memberAvatarSql = sql<string | null>`coalesce(${profiles.avatarUrl}, ${people.picture})`;

/**
 * Date-only bridge. SQLite stored `joined_at`/`next_checkin_at` as TEXT
 * "YYYY-MM-DD"; the data migration wrote them into timestamptz as UTC
 * midnight. Reading takes the UTC calendar date (the faithful round-trip of
 * the migrated value) and writing pins date-only inputs to explicit UTC
 * midnight, so the displayed/compared day never shifts under the ART offset.
 */
function dateOnly(value: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value);
  return match ? match[1] : value;
}

function toUtcMidnight(value: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00.000Z` : value;
}

function toMember(row: MemberWithPicture): StoredMember {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    role: row.role,
    status: row.status as MemberStatus,
    joinedAt: dateOnly(row.joinedAt),
    displayColor: row.displayColor ?? undefined,
    notes: row.notes ?? undefined,
    personId: row.personId,
    picture: row.picture ?? null,
  };
}

export async function listMembersDrizzle(userId: string): Promise<StoredMember[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ member: members, picture: memberAvatarSql })
    .from(members)
    .leftJoin(people, eq(people.id, members.personId))
    .leftJoin(profiles, eq(people.profileId, profiles.id))
    .where(eq(members.userId, userId))
    .orderBy(asc(members.joinedAt));
  return rows.map((row) => toMember({ ...row.member, picture: row.picture }));
}

export async function getMemberByIdDrizzle(userId: string, id: string): Promise<StoredMember | undefined> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ member: members, picture: memberAvatarSql })
    .from(members)
    .leftJoin(people, eq(people.id, members.personId))
    .leftJoin(profiles, eq(people.profileId, profiles.id))
    .where(and(eq(members.userId, userId), eq(members.id, id)));
  const row = rows[0];
  return row ? toMember({ ...row.member, picture: row.picture }) : undefined;
}

export async function insertMemberDrizzle(userId: string, input: MemberInput): Promise<StoredMember> {
  const db = getDrizzleDb();
  const id = randomUUID();
  await db.insert(members).values({
    id,
    userId,
    name: input.name,
    role: input.role,
    displayColor: input.displayColor ?? "#0a84ff",
    status: input.status,
    joinedAt: toUtcMidnight(input.joinedAt),
    notes: input.notes ?? null,
    checkinFreqDays: 30,
    lastCheckinAt: null,
    nextCheckinAt: toUtcMidnight(input.joinedAt),
    personId: null,
  });
  await reclusterCelulaDrizzle(userId);
  const row = await getMemberByIdDrizzle(userId, id);
  if (!row) throw new Error(`Member ${id} could not be read after insert.`);
  return row;
}

export async function updateMemberDrizzle(
  userId: string,
  id: string,
  input: MemberInput,
): Promise<StoredMember | undefined> {
  const db = getDrizzleDb();
  const existing = await db
    .select({ id: members.id })
    .from(members)
    .where(and(eq(members.userId, userId), eq(members.id, id)));
  if (existing.length === 0) return undefined;
  await db
    .update(members)
    .set({
      name: input.name,
      role: input.role,
      status: input.status,
      joinedAt: toUtcMidnight(input.joinedAt),
      displayColor: input.displayColor ?? "#0a84ff",
      notes: input.notes ?? null,
    })
    .where(and(eq(members.userId, userId), eq(members.id, id)));
  await reclusterCelulaDrizzle(userId);
  return getMemberByIdDrizzle(userId, id);
}

export async function searchMembersDrizzle(userId: string, queryText: string): Promise<StoredMember[]> {
  const db = getDrizzleDb();
  const pattern = `%${queryText}%`;
  const rows = await db
    .select({ member: members, picture: memberAvatarSql })
    .from(members)
    .leftJoin(people, eq(people.id, members.personId))
    .leftJoin(profiles, eq(people.profileId, profiles.id))
    .where(and(eq(members.userId, userId), or(ilike(members.name, pattern), ilike(members.role, pattern))))
    .orderBy(asc(members.joinedAt));
  return rows.map((row) => toMember({ ...row.member, picture: row.picture }));
}

/**
 * Every member with global person link and owner cell — cross-tenant name
 * source for sheet views.
 */
export async function listMembersGlobalWithPersonDrizzle(): Promise<GlobalMember[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({
      id: members.id,
      name: members.name,
      personId: members.personId,
      displayName: sql<string | null>`coalesce(${profiles.fullName}, ${people.displayName})`,
      userId: members.userId,
      celula: users.celula,
      picture: memberAvatarSql,
      email: sql<string | null>`coalesce(${profiles.email}, ${people.googleEmail})`,
    })
    .from(members)
    .leftJoin(people, eq(people.id, members.personId))
    .leftJoin(profiles, eq(people.profileId, profiles.id))
    .leftJoin(users, eq(users.id, members.userId))
    .orderBy(sql`lower(${members.name})`);
  return rows;
}

/** The single member of a cell linked to a person — the auto-match lookup. */
export async function getMemberByPersonInCelulaDrizzle(
  personId: string,
  userId: string,
): Promise<StoredMember | undefined> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ member: members, picture: memberAvatarSql })
    .from(members)
    .leftJoin(people, eq(people.id, members.personId))
    .leftJoin(profiles, eq(people.profileId, profiles.id))
    .where(and(eq(members.personId, personId), eq(members.userId, userId)));
  const row = rows[0];
  return row ? toMember({ ...row.member, picture: row.picture }) : undefined;
}

/**
 * Global auto-match lookup: exactly 1 match across ALL cells links;
 * 0 or >1 (homonyms) stays undefined for manual resolution.
 */
export async function getMemberByPersonGlobalDrizzle(personId: string): Promise<StoredMember | undefined> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ member: members, picture: memberAvatarSql })
    .from(members)
    .leftJoin(people, eq(people.id, members.personId))
    .leftJoin(profiles, eq(people.profileId, profiles.id))
    .where(eq(members.personId, personId));
  if (rows.length !== 1 || !rows[0]) return undefined;
  return toMember({ ...rows[0].member, picture: rows[0].picture });
}

/** Batch auto-match: resolves MANY person_ids in ONE IN query. */
export async function listMembersByPersonIdsDrizzle(personIds: string[]): Promise<StoredMember[]> {
  if (personIds.length === 0) return [];
  const db = getDrizzleDb();
  const rows = await db
    .select({ member: members, picture: memberAvatarSql })
    .from(members)
    .leftJoin(people, eq(people.id, members.personId))
    .leftJoin(profiles, eq(people.profileId, profiles.id))
    .where(inArray(members.personId, personIds));
  return rows.map((row) => toMember({ ...row.member, picture: row.picture }));
}

/**
 * Re-links every member of a cell to their global person by normalized name
 * — same rule as the boot backfill, scoped to one tenant. Clusters of size 1
 * get linked, same-name clusters return to NULL (homonym-safe).
 */
export async function reclusterCelulaDrizzle(
  userId: string,
): Promise<{ linked: number; duplicates: number }> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ id: members.id, name: members.name, personId: members.personId })
    .from(members)
    .where(eq(members.userId, userId));
  const clusters = new Map<string, Array<{ id: string; name: string; personId: string | null }>>();
  for (const row of rows) {
    const canonical = normalizePersonName(row.name);
    if (!canonical) continue;
    const cluster = clusters.get(canonical);
    if (cluster) {
      cluster.push({ id: row.id, name: row.name, personId: row.personId });
    } else {
      clusters.set(canonical, [{ id: row.id, name: row.name, personId: row.personId }]);
    }
  }

  let linked = 0;
  let duplicates = 0;
  const now = new Date().toISOString();
  for (const [canonical, cluster] of clusters) {
    if (cluster.length > 1) {
      duplicates += 1;
      for (const member of cluster) {
        if (member.personId !== null) {
          await db.update(members).set({ personId: null }).where(eq(members.id, member.id));
        }
      }
      continue;
    }
    const member = cluster[0];
    await db
      .insert(people)
      .values({ id: canonical, canonicalName: canonical, displayName: member.name, createdAt: now })
      .onConflictDoNothing({ target: people.canonicalName });
    if (member.personId === canonical) continue;
    await db.update(members).set({ personId: canonical }).where(eq(members.id, member.id));
    linked += 1;
  }
  return { linked, duplicates };
}

/**
 * Removes a person from the project: deletes EVERY members row linked to
 * `personId` across all celulas. A single DELETE is already atomic. The people
 * row and its history stay intact by design. Returns the number of removed
 * rows (0 = person unknown or already unlinked). Mirrors members.ts
 * `deleteMembersByPersonId`.
 */
export async function deleteMembersByPersonIdDrizzle(personId: string): Promise<number> {
  if (!personId) return 0;
  const removed = await getDrizzleDb()
    .delete(members)
    .where(eq(members.personId, personId))
    .returning({ id: members.id });
  return removed.length;
}
