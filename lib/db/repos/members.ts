/**
 * Members repository — queries over the shared client, filtered by tenant.
 */
import { randomUUID } from "node:crypto"

import { mutate, query, queryOne } from "../query"
import type { MemberRow } from "../schema"
import type { Member, MemberStatus } from "@/lib/domain"
import { normalizePersonName } from "@/lib/domain/person"

/** Member as stored: tenant owner + optional global person link. */
export type StoredMember = Member & {
  /** Tenant that owns this member row (supervisor roster). */
  userId: string
  /**
   * Global person identity (people.id). Nullable on purpose: same-celula
   * homonyms keep NULL (manual resolution) — the auto-match never touches
   * them.
   */
  personId: string | null
}

function toMember(row: MemberRow & { picture?: string | null }): StoredMember {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    role: row.role,
    status: row.status as MemberStatus,
    joinedAt: row.joined_at,
    displayColor: row.display_color ?? undefined,
    notes: row.notes ?? undefined,
    personId: row.person_id,
    picture: row.picture ?? null,
  }
}

export async function listMembers(userId: string): Promise<StoredMember[]> {
  const rows = await query<MemberRow & { picture: string | null }>(
    `SELECT m.*, p.picture AS picture
     FROM members m
     LEFT JOIN people p ON p.id = m.person_id
     WHERE m.user_id = ? ORDER BY m.joined_at ASC`,
    [userId],
  )
  return rows.map(toMember)
}

export async function getMemberById(userId: string, id: string): Promise<StoredMember | undefined> {
  const row = await queryOne<MemberRow & { picture: string | null }>(
    `SELECT m.*, p.picture AS picture
     FROM members m
     LEFT JOIN people p ON p.id = m.person_id
     WHERE m.user_id = ? AND m.id = ?`,
    [userId, id],
  )
  return row ? toMember(row) : undefined
}

export type MemberInput = {
  name: string
  role: string
  status: MemberStatus
  joinedAt: string
  displayColor?: string
  notes?: string
}

export async function insertMember(userId: string, input: MemberInput): Promise<StoredMember> {
  const id = randomUUID()
  await mutate(
    `INSERT INTO members
     (id, user_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 30, NULL, ?)`,
    [id, userId, input.name, input.role, input.displayColor ?? null, input.status, input.joinedAt, input.notes ?? null, input.joinedAt],
  )
  await reclusterCelula(userId)
  const row = await queryOne<MemberRow & { picture: string | null }>(
    `SELECT m.*, p.picture AS picture
     FROM members m
     LEFT JOIN people p ON p.id = m.person_id
     WHERE m.user_id = ? AND m.id = ?`,
    [userId, id],
  )
  if (!row) throw new Error(`Member ${id} could not be read after insert.`)
  return toMember(row)
}

export async function updateMember(userId: string, id: string, input: MemberInput): Promise<StoredMember | undefined> {
  const changes = await mutate(
    `UPDATE members SET name = ?, role = ?, status = ?, joined_at = ?, display_color = ?, notes = ?
     WHERE user_id = ? AND id = ?`,
    [input.name, input.role, input.status, input.joinedAt, input.displayColor ?? null, input.notes ?? null, userId, id],
  )
  if (changes === 0) return undefined
  await reclusterCelula(userId)
  const row = await queryOne<MemberRow & { picture: string | null }>(
    `SELECT m.*, p.picture AS picture
     FROM members m
     LEFT JOIN people p ON p.id = m.person_id
     WHERE m.user_id = ? AND m.id = ?`,
    [userId, id],
  )
  return row ? toMember(row) : undefined
}

export async function searchMembers(userId: string, queryText: string): Promise<StoredMember[]> {
  const rows = await query<MemberRow & { picture: string | null }>(
    `SELECT m.*, p.picture AS picture
     FROM members m
     LEFT JOIN people p ON p.id = m.person_id
     WHERE m.user_id = ? AND (m.name LIKE ? OR m.role LIKE ?) ORDER BY m.joined_at ASC`,
    [userId, `%${queryText}%`, `%${queryText}%`],
  )
  return rows.map(toMember)
}

// ---------------------------------------------------------------------------
// Global person identity
// ---------------------------------------------------------------------------

/** Member with its global person link and owner celula (cross-tenant view). */
export type GlobalMember = {
  id: string
  name: string
  /** people.display_name (first-seen name) — preferred over members.name. */
  displayName: string | null
  personId: string | null
  userId: string
  /** users.celula of the owner (PM celula filter). */
  celula: string | null
  /** people.picture (Google photo) — null when never linked via OAuth. */
  picture: string | null
  /** people.google_email — corporate email (null until OAuth / manual set). */
  email: string | null
}

/**
 * Every member with their global person link and owner celula — the
 * cross-tenant name source for sheet views (replaces the per-tenant
 * `listMembers` in views: other-celula workers resolve to their real name
 * instead of "Miembro eliminado").
 */
export async function listMembersGlobalWithPerson(): Promise<GlobalMember[]> {
  return query<GlobalMember>(
    `SELECT m.id,
            m.name,
            m.person_id AS personId,
            p.display_name AS displayName,
            m.user_id AS userId,
            u.celula AS celula,
            p.picture AS picture,
            p.google_email AS email
     FROM members m
     LEFT JOIN people p ON p.id = m.person_id
     LEFT JOIN users u ON u.id = m.user_id
     ORDER BY m.name COLLATE NOCASE`,
  )
}

/**
 * The single member of a celula linked to a given person — the auto-match
 * lookup. The partial UNIQUE index (person_id, user_id) guarantees at most
 * one row, so a hit is never ambiguous.
 */
export async function getMemberByPersonInCelula(personId: string, userId: string): Promise<StoredMember | undefined> {
  const row = await queryOne<MemberRow & { picture: string | null }>(
    `SELECT m.*, p.picture AS picture
     FROM members m
     LEFT JOIN people p ON p.id = m.person_id
     WHERE m.person_id = ? AND m.user_id = ?`,
    [personId, userId],
  )
  return row ? toMember(row) : undefined
}

/**
 * Global auto-match lookup for shared/general tasks: the single member
 * across ALL celulas linked to a person. Exactly 1 match → linked;
 * 0 or >1 (homonyms in different celulas, or one person rostered by more
 * than one supervisor) → undefined so the link falls to manual resolution.
 */
export async function getMemberByPersonGlobal(personId: string): Promise<StoredMember | undefined> {
  const rows = await query<MemberRow & { picture: string | null }>(
    `SELECT m.*, p.picture AS picture
     FROM members m
     LEFT JOIN people p ON p.id = m.person_id
     WHERE m.person_id = ?`,
    [personId],
  )
  if (rows.length !== 1) return undefined
  return toMember(rows[0])
}

/**
 * Batch del auto-match del sync (CAPA 1): resuelve VARIOS person_id en UNA
 * sola query IN, en vez de un SELECT por canonical (~50 por sync por
 * tarea). El caller agrupa por person_id y conserva solo los canonicals
 * con EXACTAMENTE 1 fila — la misma regla que getMemberByPersonGlobal
 * (0 o >1 → ambiguo → sin match), con las mismas filas de entrada.
 */
export async function listMembersByPersonIds(personIds: string[]): Promise<StoredMember[]> {
  if (personIds.length === 0) return []
  const placeholders = personIds.map(() => "?").join(",")
  const rows = await query<MemberRow & { picture: string | null }>(
    `SELECT m.*, p.picture AS picture
     FROM members m
     LEFT JOIN people p ON p.id = m.person_id
     WHERE m.person_id IN (${placeholders})`,
    personIds,
  )
  return rows.map(toMember)
}

/**
 * Removes a person from the project: deletes EVERY members row linked to
 * `personId` across all celulas. A single DELETE statement is already
 * atomic, so no multi-statement transaction is needed (repo-wide rule:
 * never `transaction()` on libsql — orphaned connection). The people row
 * and its history (logs, feedback) stay intact by design.
 *
 * Returns the number of removed member rows (0 = person unknown or
 * already unlinked).
 */
export async function deleteMembersByPersonId(personId: string): Promise<number> {
  if (!personId) return 0
  return mutate("DELETE FROM members WHERE person_id = ?", [personId])
}

/**
 * Re-links every member of a celula (user_id) to their global person by
 * normalized name — the same rule as the boot backfill, scoped to one
 * tenant. Called after member insert/update (name changes) so the person_id
 * invariant self-heals: clusters of size 1 get linked, same-name clusters
 * return to NULL (homonym-safe, manual resolution).
 */
export async function reclusterCelula(userId: string): Promise<{ linked: number; duplicates: number }> {
  const rows = await query<{ id: string; name: string; person_id: string | null }>(
    "SELECT id, name, person_id FROM members WHERE user_id = ?",
    [userId],
  )
  const clusters = new Map<string, Array<{ id: string; name: string; personId: string | null }>>()
  for (const row of rows) {
    const canonical = normalizePersonName(row.name)
    if (!canonical) continue
    const cluster = clusters.get(canonical)
    if (cluster) {
      cluster.push({ id: row.id, name: row.name, personId: row.person_id })
    } else {
      clusters.set(canonical, [{ id: row.id, name: row.name, personId: row.person_id }])
    }
  }

  let linked = 0
  let duplicates = 0
  const now = new Date().toISOString()
  for (const [canonical, cluster] of clusters) {
    if (cluster.length > 1) {
      // Same-name homonyms in the same celula: ambiguity → all NULL.
      duplicates += 1
      for (const member of cluster) {
        if (member.personId !== null) {
          await mutate("UPDATE members SET person_id = NULL WHERE id = ?", [member.id])
        }
      }
      continue
    }
    const member = cluster[0]
    // Person upsert is unconditional (ON CONFLICT DO NOTHING): the row is
    // guaranteed to exist even when the member is already linked.
    await mutate(
      "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (canonical_name) DO NOTHING",
      [canonical, canonical, member.name, now],
    )
    // Already linked to this canonical → nothing to do (idempotent).
    if (member.personId === canonical) continue
    await mutate("UPDATE members SET person_id = ? WHERE id = ?", [canonical, member.id])
    linked += 1
  }
  return { linked, duplicates }
}
