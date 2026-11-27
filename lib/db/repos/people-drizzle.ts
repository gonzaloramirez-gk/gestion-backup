/**
 * People repository — Drizzle (Supabase Postgres).
 *
 * `people` keeps only tracker-specific data (canonical name, Google claims,
 * Calendar token). The visible identity — name, email, avatar — comes from
 * `auth_custom.profiles` via `people.profile_id` (LEFT JOIN with a local
 * fallback for historical rows without a profile: 11 at the 2026-11-26
 * backfill).
 *
 * The tracker never writes to `profiles`. A soft-deleted profile blocks the
 * Google login but does not erase the historical person row.
 */
import { and, eq, inArray, isNotNull, or, sql } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { profiles } from "../auth-custom-schema";
import { members, people, users } from "../drizzle-schema";
import { decryptSecret, encryptSecret } from "../../auth/encrypt";
import { normalizeRowTimestamps } from "./normalize-row";
import type { CelulaPerson, Person } from "./people";

export { type CelulaPerson, type Person } from "./people";

type ProfileRow = typeof profiles.$inferSelect;
type PersonJoinRow = { person: typeof people.$inferSelect; profile: ProfileRow | null };

/** Identidad activa: un profile soft-deleted no pisa los datos locales. */
function identityOf(row: PersonJoinRow): ProfileRow | null {
  return row.profile && row.profile.deletedAt === null ? row.profile : null;
}

function toPerson(row: PersonJoinRow): Person {
  const person = row.person;
  const identity = identityOf(row);
  return normalizeRowTimestamps({
    id: person.id,
    profileId: person.profileId,
    canonicalName: person.canonicalName,
    displayName: identity?.fullName ?? person.displayName,
    createdAt: identity?.createdAt ?? person.createdAt,
    googleSub: person.googleSub,
    googleEmail: identity?.email ?? person.googleEmail,
    emailVerified: person.emailVerified,
    givenName: person.givenName,
    familyName: person.familyName,
    picture: identity?.avatarUrl ?? person.picture,
    hd: person.hd,
    locale: person.locale,
  });
}

function personSelect(db: ReturnType<typeof getDrizzleDb>) {
  return db
    .select({ person: people, profile: profiles })
    .from(people)
    .leftJoin(profiles, eq(people.profileId, profiles.id));
}

/** Exact email match against profiles.email or the persisted Google email. */
export async function getPersonByEmailDrizzle(email: string): Promise<Person | undefined> {
  const db = getDrizzleDb();
  const rows = await personSelect(db).where(
    or(
      sql`lower(${people.googleEmail}) = lower(${email})`,
      sql`lower(${profiles.email}) = lower(${email})`,
    ),
  );
  const row = rows[0];
  if (!row) return undefined;
  if (row.profile && row.profile.deletedAt !== null) return undefined;
  return toPerson(row);
}

/** Canonical-name match (normalizePersonName output == people.canonical_name). */
export async function getPersonByCanonicalDrizzle(canonicalName: string): Promise<Person | undefined> {
  const db = getDrizzleDb();
  const rows = await personSelect(db).where(eq(people.canonicalName, canonicalName));
  const row = rows[0];
  if (!row) return undefined;
  if (row.profile && row.profile.deletedAt !== null) return undefined;
  return toPerson(row);
}

export async function getPersonByIdDrizzle(id: string): Promise<Person | undefined> {
  const db = getDrizzleDb();
  const rows = await personSelect(db).where(eq(people.id, id));
  return rows[0] ? toPerson(rows[0]) : undefined;
}

/** Batch by ids: ONE IN query instead of one SELECT per meeting. */
export async function getPersonsByIdsDrizzle(ids: string[]): Promise<Person[]> {
  if (ids.length === 0) return [];
  const db = getDrizzleDb();
  const rows = await personSelect(db).where(inArray(people.id, ids));
  return rows.map(toPerson);
}

/** Every person row, ordered by the visible display name. */
export async function listPeopleDrizzle(): Promise<Person[]> {
  const db = getDrizzleDb();
  const rows = await personSelect(db).orderBy(
    sql`lower(coalesce(${profiles.fullName}, ${people.displayName}))`,
  );
  return rows.map(toPerson);
}

/** Google claims persisted onto an existing person row (spec 1.x). */
export async function upsertGoogleClaimsDrizzle(
  personId: string,
  claims: {
    sub: string
    email: string | null
    emailVerified: boolean | null
    givenName: string | null
    familyName: string | null
    picture: string | null
    hd: string | null
    locale: string | null
  },
): Promise<void> {
  const db = getDrizzleDb();
  const emailVerified = claims.emailVerified === null ? null : claims.emailVerified ? 1 : 0;
  try {
    await db
      .update(people)
      .set({
        googleSub: claims.sub,
        googleEmail: claims.email,
        emailVerified,
        givenName: claims.givenName,
        familyName: claims.familyName,
        picture: claims.picture,
        hd: claims.hd,
        locale: claims.locale,
      })
      .where(eq(people.id, personId));
  } catch (error) {
    // UNIQUE(google_sub)/UNIQUE(google_email) collision: another person row
    // already owns this Google account. Keep the identity claims but drop
    // sub/email — the account stays matched to its original owner.
    const message = error instanceof Error ? error.message : "";
    if (!message.includes("unique") && !message.includes("UNIQUE")) throw error;
    await db
      .update(people)
      .set({
        emailVerified,
        givenName: claims.givenName,
        familyName: claims.familyName,
        picture: claims.picture,
        hd: claims.hd,
        locale: claims.locale,
      })
      .where(eq(people.id, personId));
  }
}

/** Sets (or clears) the corporate Google email of a person (member form). */
export async function setPersonEmailDrizzle(personId: string, email: string | null): Promise<void> {
  const db = getDrizzleDb();
  await db.update(people).set({ googleEmail: email }).where(eq(people.id, personId));
}

/**
 * People linked to active members of a cell (users.celula), via
 * members.person_id — the "assign to all" universe.
 */
export async function listPersonsByCelulaDrizzle(celulaName: string): Promise<CelulaPerson[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({
      personId: people.id,
      displayName: sql<string>`coalesce(${profiles.fullName}, ${people.displayName})`,
      canonicalName: people.canonicalName,
      email: sql<string | null>`coalesce(${profiles.email}, ${people.googleEmail})`,
      picture: sql<string | null>`coalesce(${profiles.avatarUrl}, ${people.picture})`,
    })
    .from(members)
    .innerJoin(people, eq(people.id, members.personId))
    .innerJoin(users, eq(users.id, members.userId))
    .leftJoin(profiles, eq(people.profileId, profiles.id))
    .where(and(eq(users.celula, celulaName), eq(members.status, "active")))
    .groupBy(
      people.id,
      people.displayName,
      people.canonicalName,
      people.googleEmail,
      people.picture,
      profiles.fullName,
      profiles.email,
      profiles.avatarUrl,
    )
    .orderBy(sql`lower(coalesce(${profiles.fullName}, ${people.displayName}))`);
  return rows.map((row) => ({
    personId: row.personId,
    displayName: row.displayName,
    canonicalName: row.canonicalName,
    email: row.email,
    picture: row.picture,
  }));
}

/** Every cell name with people to assign to (assign UI switcher). */
export async function listCelulasDrizzle(): Promise<string[]> {
  const db = getDrizzleDb();
  // Postgres rejects `SELECT DISTINCT celula ... ORDER BY lower(celula)` with
  // 42P10 (the ORDER BY expression must appear in the select list); SQLite
  // allowed it. Keep DISTINCT on `celula` (same rows as the original) and
  // apply the NOCASE ordering in JS to mirror `ORDER BY u.celula COLLATE NOCASE`.
  const rows = await db
    .selectDistinct({ celula: users.celula })
    .from(users)
    .innerJoin(members, eq(members.userId, users.id))
    .where(and(isNotNull(users.celula), eq(members.status, "active")));
  return rows
    .map((row) => row.celula)
    .filter((celula): celula is string => celula !== null)
    .sort((a, b) => {
      const lowerA = a.toLowerCase();
      const lowerB = b.toLowerCase();
      if (lowerA !== lowerB) return lowerA < lowerB ? -1 : 1;
      return a < b ? -1 : a > b ? 1 : 0;
    });
}

/**
 * Saves (or clears) a person's encrypted Google Calendar refresh token.
 * Null clears the link. The token never leaves the server.
 */
export async function setGoogleRefreshTokenDrizzle(
  personId: string,
  refreshToken: string | null,
): Promise<void> {
  const db = getDrizzleDb();
  if (refreshToken === null) {
    await db
      .update(people)
      .set({ googleRefreshToken: null, googleCalendarLinkedAt: null })
      .where(eq(people.id, personId));
    return;
  }
  await db
    .update(people)
    .set({ googleRefreshToken: encryptSecret(refreshToken), googleCalendarLinkedAt: new Date().toISOString() })
    .where(eq(people.id, personId));
}

/** Reads and DECRYPTS a person's refresh token; null when not linked. */
export async function getGoogleRefreshTokenDrizzle(personId: string): Promise<string | null> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ googleRefreshToken: people.googleRefreshToken })
    .from(people)
    .where(eq(people.id, personId));
  const raw = rows[0]?.googleRefreshToken;
  if (!raw) return null;
  try {
    return decryptSecret(raw);
  } catch {
    return null;
  }
}
