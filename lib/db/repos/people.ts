/**
 * People repository — global person identity (migration 027) + Google
 * claims (migration 028). The OAuth match priority is: exact email →
 * normalized name → unknown (spec 1.x).
 */
import { mutate, query, queryOne } from "../query"
import type { PersonRow } from "../schema"
import { decryptSecret, encryptSecret } from "../../auth/encrypt"

export type Person = {
  id: string
  /** Vínculo con auth_custom.profiles; null en libsql y en históricos. */
  profileId: string | null
  canonicalName: string
  displayName: string
  createdAt: string
  googleSub: string | null
  googleEmail: string | null
  emailVerified: number | null
  givenName: string | null
  familyName: string | null
  picture: string | null
  hd: string | null
  locale: string | null
}

export function toPerson(row: PersonRow): Person {
  return {
    id: row.id,
    profileId: null,
    canonicalName: row.canonical_name,
    displayName: row.display_name,
    createdAt: row.created_at,
    googleSub: row.google_sub,
    googleEmail: row.google_email,
    emailVerified: row.email_verified,
    givenName: row.given_name,
    familyName: row.family_name,
    picture: row.picture,
    hd: row.hd,
    locale: row.locale,
  }
}

/** Exact email match against persisted Google emails (case-insensitive). */
export async function getPersonByEmail(email: string): Promise<Person | undefined> {
  const row = await queryOne<PersonRow>("SELECT * FROM people WHERE google_email = ? COLLATE NOCASE", [email])
  return row ? toPerson(row) : undefined
}

/** Canonical-name match (normalizePersonName output == people.canonical_name). */
export async function getPersonByCanonical(canonicalName: string): Promise<Person | undefined> {
  const row = await queryOne<PersonRow>("SELECT * FROM people WHERE canonical_name = ?", [canonicalName])
  return row ? toPerson(row) : undefined
}

export async function getPersonById(id: string): Promise<Person | undefined> {
  const row = await queryOne<PersonRow>("SELECT * FROM people WHERE id = ?", [id])
  return row ? toPerson(row) : undefined
}

/**
 * Batch por ids (CAPA 1): UNA query IN en vez de un SELECT por reunión en
 * detectMeetingsNow. Mismas filas que N getPersonById.
 */
export async function getPersonsByIds(ids: string[]): Promise<Person[]> {
  if (ids.length === 0) return []
  const placeholders = ids.map(() => "?").join(",")
  const rows = await query<PersonRow>(`SELECT * FROM people WHERE id IN (${placeholders})`, ids)
  return rows.map(toPerson)
}

/** Every person row, ordered by display name (dev-login discoverability). */
export async function listPeople(): Promise<Person[]> {
  const rows = await query<PersonRow>("SELECT * FROM people ORDER BY display_name COLLATE NOCASE")
  return rows.map(toPerson)
}

/** Google claims persisted onto an existing person row (spec 1.x). */
export async function upsertGoogleClaims(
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
  const args = [
    claims.sub,
    claims.email,
    claims.emailVerified === null ? null : claims.emailVerified ? 1 : 0,
    claims.givenName,
    claims.familyName,
    claims.picture,
    claims.hd,
    claims.locale,
    personId,
  ]
  try {
    await mutate(
      `UPDATE people
       SET google_sub = ?, google_email = ?, email_verified = ?, given_name = ?,
           family_name = ?, picture = ?, hd = ?, locale = ?
       WHERE id = ?`,
      args,
    )
  } catch (error) {
    // UNIQUE(google_sub)/UNIQUE(google_email) collision: another person row
    // already owns this Google account (pathological name-match). Keep the
    // identity claims but drop sub/email — the account stays matched to its
    // original owner and this person keeps name-based matching.
    const message = error instanceof Error ? error.message : ""
    if (!message.includes("UNIQUE constraint failed")) throw error
    await mutate(
      `UPDATE people
       SET email_verified = ?, given_name = ?, family_name = ?, picture = ?, hd = ?, locale = ?
       WHERE id = ?`,
      [
        claims.emailVerified === null ? null : claims.emailVerified ? 1 : 0,
        claims.givenName,
        claims.familyName,
        claims.picture,
        claims.hd,
        claims.locale,
        personId,
      ],
    )
  }
}

export type CelulaPerson = {
  personId: string
  displayName: string
  canonicalName: string
  /** Null for members not yet linked to a global person. */
  email: string | null
  /** Google photo URL — null when never linked via OAuth. Optional for legacy constructors. */
  picture?: string | null
}

/** Set (or clear) the corporate Google email of a person (member form). */
export async function setPersonEmail(personId: string, email: string | null): Promise<void> {
  await mutate("UPDATE people SET google_email = ? WHERE id = ?", [email, personId])
}

/**
 * People linked to active members of a celula (users.celula), via
 * members.person_id — the "assign to all" universe (design D9). Takes the
 * celula NAME so supervisors can assign cross-celula (spec 3.2).
 */
export async function listPersonsByCelula(celulaName: string): Promise<CelulaPerson[]> {
  const rows = await query<CelulaPerson>(
    `SELECT p.id AS personId,
            p.display_name AS displayName,
            p.canonical_name AS canonicalName,
            p.google_email AS email,
            p.picture AS picture
     FROM members m
     JOIN people p ON p.id = m.person_id
     JOIN users u ON u.id = m.user_id
     WHERE u.celula = ? AND m.status = 'active'
     GROUP BY p.id
     ORDER BY p.display_name COLLATE NOCASE`,
    [celulaName],
  )
  return rows
}

/** Every celula name with people to assign to (assign UI switcher). */
export async function listCelulas(): Promise<string[]> {
  const rows = await query<{ celula: string }>(
    `SELECT DISTINCT u.celula AS celula
     FROM users u
     JOIN members m ON m.user_id = u.id
     WHERE u.celula IS NOT NULL AND m.status = 'active'
     ORDER BY u.celula COLLATE NOCASE`,
  )
  return rows.map((row) => row.celula)
}

// ---------------------------------------------------------------------------
// Google Calendar refresh token (Fase 1 google-calendar-meetings)
// ---------------------------------------------------------------------------

/**
 * Guarda (o limpia) el refresh token de Google Calendar de una persona, CIFRADO
 * en reposo (AES-256-GCM). `null` limpia la vinculación. Marca el timestamp de
 * vinculación. El token nunca se expone fuera del server.
 */
export async function setGoogleRefreshToken(personId: string, refreshToken: string | null): Promise<void> {
  if (refreshToken === null) {
    await mutate(
      "UPDATE people SET google_refresh_token = NULL, google_calendar_linked_at = NULL WHERE id = ?",
      [personId],
    )
    return
  }
  await mutate(
    "UPDATE people SET google_refresh_token = ?, google_calendar_linked_at = ? WHERE id = ?",
    [encryptSecret(refreshToken), new Date().toISOString(), personId],
  )
}

/** Lee y DESCIFRA el refresh token de una persona; null si no está vinculado. */
export async function getGoogleRefreshToken(personId: string): Promise<string | null> {
  const row = await queryOne<{ google_refresh_token: string | null }>(
    "SELECT google_refresh_token FROM people WHERE id = ?",
    [personId],
  )
  if (!row?.google_refresh_token) return null
  try {
    return decryptSecret(row.google_refresh_token)
  } catch {
    // Payload corrupto o clave inválida → tratar como no vinculado.
    return null
  }
}
