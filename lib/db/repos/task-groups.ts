/**
 * Task groups repository — reusable person groups for /daily-tasks
 * (migration 039).
 *
 * Groups are SHARED for reading and assignment: every supervisor sees every
 * group (with its owner) and can assign by any of them. Only the owner can
 * mutate a group: create/rename/members/delete queries are owner-scoped, so
 * a supervisor can never touch another supervisor's groups. Members are
 * global people (people.id) — groups are cross-celula by design.
 */
import { randomUUID } from "node:crypto"

import { mutate, query } from "../query"
import type { CelulaPerson } from "./people"

export type GroupWithMembers = {
  id: string
  name: string
  ownerUserId: string
  ownerUsername: string | null
  members: CelulaPerson[]
}

type GroupMemberRow = {
  id: string
  name: string
  ownerUserId: string
  ownerUsername: string | null
  personId: string | null
  displayName: string | null
  canonicalName: string | null
  email: string | null
}

const GROUP_SELECT = `SELECT g.id,
            g.name,
            g.owner_user_id AS ownerUserId,
            u.username AS ownerUsername,
            p.id AS personId,
            p.display_name AS displayName,
            p.canonical_name AS canonicalName,
            p.google_email AS email
     FROM task_groups g
     LEFT JOIN users u ON u.id = g.owner_user_id
     LEFT JOIN task_group_members tgm ON tgm.group_id = g.id
     LEFT JOIN people p ON p.id = tgm.person_id`

function toGroups(rows: GroupMemberRow[]): GroupWithMembers[] {
  const byGroup = new Map<string, GroupWithMembers>()
  for (const row of rows) {
    let group = byGroup.get(row.id)
    if (!group) {
      group = {
        id: row.id,
        name: row.name,
        ownerUserId: row.ownerUserId,
        ownerUsername: row.ownerUsername,
        members: [],
      }
      byGroup.set(row.id, group)
    }
    if (row.personId && row.displayName && row.canonicalName) {
      group.members.push({
        personId: row.personId,
        displayName: row.displayName,
        canonicalName: row.canonicalName,
        email: row.email,
      })
    }
  }
  return [...byGroup.values()]
}

/** INSERT a group for the owner; returns the new group id. */
export async function createGroup(ownerUserId: string, name: string): Promise<string> {
  const id = randomUUID()
  await mutate(
    "INSERT INTO task_groups (id, name, owner_user_id, created_at) VALUES (?, ?, ?, ?)",
    [id, name, ownerUserId, new Date().toISOString()],
  )
  return id
}

/** Every group with its members and owner, ordered by name — shared view. */
export async function listGroups(): Promise<GroupWithMembers[]> {
  const rows = await query<GroupMemberRow>(`${GROUP_SELECT} ORDER BY g.name COLLATE NOCASE`)
  return toGroups(rows)
}

/** One group with its members; undefined when the id does not exist. */
export async function getGroupById(groupId: string): Promise<GroupWithMembers | undefined> {
  const rows = await query<GroupMemberRow>(`${GROUP_SELECT} WHERE g.id = ?`, [groupId])
  return toGroups(rows)[0]
}

/** One OWNED group with its members; undefined when it is not the owner's. */
export async function getGroupWithMembers(ownerUserId: string, groupId: string): Promise<GroupWithMembers | undefined> {
  const rows = await query<GroupMemberRow>(`${GROUP_SELECT} WHERE g.id = ? AND g.owner_user_id = ?`, [groupId, ownerUserId])
  return toGroups(rows)[0]
}

/** Rename an owned group; false when the group is not the owner's. */
export async function updateGroupName(ownerUserId: string, groupId: string, name: string): Promise<boolean> {
  const changes = await mutate(
    "UPDATE task_groups SET name = ? WHERE id = ? AND owner_user_id = ?",
    [name, groupId, ownerUserId],
  )
  return changes > 0
}

/**
 * Replace the member set of an owned group (DELETE + INSERT). Both the
 * delete and the insert are owner-scoped, so a foreign group is never
 * touched. UNIQUE(group_id, person_id) + ON CONFLICT DO NOTHING make
 * duplicate personIds a no-op.
 */
export async function setGroupMembers(ownerUserId: string, groupId: string, personIds: string[]): Promise<void> {
  await mutate(
    `DELETE FROM task_group_members
     WHERE group_id IN (SELECT id FROM task_groups WHERE id = ? AND owner_user_id = ?)`,
    [groupId, ownerUserId],
  )
  for (const personId of personIds) {
    await mutate(
      `INSERT INTO task_group_members (id, group_id, person_id, created_at)
       SELECT ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM task_groups WHERE id = ? AND owner_user_id = ?)
       ON CONFLICT (group_id, person_id) DO NOTHING`,
      [randomUUID(), groupId, personId, new Date().toISOString(), groupId, ownerUserId],
    )
  }
}

/** Delete an owned group; CASCADE removes its members. False when foreign. */
export async function deleteGroup(ownerUserId: string, groupId: string): Promise<boolean> {
  const changes = await mutate(
    "DELETE FROM task_groups WHERE id = ? AND owner_user_id = ?",
    [groupId, ownerUserId],
  )
  return changes > 0
}

/**
 * Active personIds of a group, resolved at assign time: a person counts
 * when she has AT LEAST ONE active member row anywhere (design D2 — the
 * same universe as the assign selector). Shared: any supervisor can resolve
 * any group. DISTINCT: multiple member rows never duplicate the person.
 */
export async function resolveGroupActivePersonIds(groupId: string): Promise<string[]> {
  const rows = await query<{ personId: string }>(
    `SELECT DISTINCT tgm.person_id AS personId
     FROM task_group_members tgm
     JOIN members m ON m.person_id = tgm.person_id
     WHERE tgm.group_id = ? AND m.status = 'active'`,
    [groupId],
  )
  return rows.map((row) => row.personId)
}