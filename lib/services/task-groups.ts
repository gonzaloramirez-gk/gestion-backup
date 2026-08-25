/**
 * Task groups service — use cases over the task-groups repo.
 *
 * Invariants live here (design D3/D10): ownership checks for CRUD (only the
 * owner mutates), non-empty unique names, ≥1 real member, and active-person
 * resolution at assign time. Groups are SHARED for reading and assignment:
 * every supervisor can list and assign by every group; only the owner
 * renames/edits/deletes. The repo stays pure SQL + scoping; this layer adds
 * the user-facing rules.
 */
import { queryOne } from "@/lib/db/query"
import { getPersonById } from "@/lib/db/repos/people"
import {
  createGroup,
  deleteGroup,
  getGroupById,
  getGroupWithMembers,
  resolveGroupActivePersonIds,
  setGroupMembers,
  updateGroupName,
  type GroupWithMembers,
} from "@/lib/db/repos/task-groups"

export type CreateGroupInput = {
  name: string
  personIds: string[]
}

export type UpdateGroupPatch = {
  name?: string
  personIds?: string[]
}

/** Create a named group with ≥1 real person (deduped). */
export async function createGroupForUser(userId: string, input: CreateGroupInput): Promise<GroupWithMembers> {
  const name = input.name.trim()
  if (!name) throw new Error("El nombre del grupo es obligatorio.")

  const personIds = [...new Set(input.personIds.filter(Boolean))]
  if (personIds.length === 0) throw new Error("Elegí al menos una persona para el grupo.")
  for (const personId of personIds) {
    const person = await getPersonById(personId)
    if (!person) throw new Error(`La persona ${personId} no existe.`)
  }

  const existing = await queryOne<{ id: string }>(
    "SELECT id FROM task_groups WHERE owner_user_id = ? AND name = ?",
    [userId, name],
  )
  if (existing) throw new Error("Ya existe un grupo con ese nombre.")

  try {
    const groupId = await createGroup(userId, name)
    await setGroupMembers(userId, groupId, personIds)
    const group = await getGroupWithMembers(userId, groupId)
    if (!group) throw new Error("El grupo no existe o no te pertenece.")
    return group
  } catch (error) {
    // UNIQUE(owner_user_id, name) race between the pre-check and the INSERT.
    const message = error instanceof Error ? error.message : ""
    if (message.includes("UNIQUE constraint failed")) {
      throw new Error("Ya existe un grupo con ese nombre.")
    }
    throw error
  }
}

/** Rename and/or replace members of an owned group. */
export async function updateGroupForUser(userId: string, groupId: string, patch: UpdateGroupPatch): Promise<void> {
  const group = await getGroupWithMembers(userId, groupId)
  if (!group) throw new Error("El grupo no existe o no te pertenece.")

  if (patch.name !== undefined) {
    const name = patch.name.trim()
    if (!name) throw new Error("El nombre del grupo es obligatorio.")
    const duplicate = await queryOne<{ id: string }>(
      "SELECT id FROM task_groups WHERE owner_user_id = ? AND name = ? AND id != ?",
      [userId, name, groupId],
    )
    if (duplicate) throw new Error("Ya existe un grupo con ese nombre.")
    const renamed = await updateGroupName(userId, groupId, name)
    if (!renamed) throw new Error("El grupo no existe o no te pertenece.")
  }

  if (patch.personIds !== undefined) {
    const personIds = [...new Set(patch.personIds.filter(Boolean))]
    if (personIds.length === 0) throw new Error("Elegí al menos una persona para el grupo.")
    for (const personId of personIds) {
      const person = await getPersonById(personId)
      if (!person) throw new Error(`La persona ${personId} no existe.`)
    }
    await setGroupMembers(userId, groupId, personIds)
  }
}

/** Delete an owned group (CASCADE removes members; assignments untouched). */
export async function deleteGroupForUser(userId: string, groupId: string): Promise<boolean> {
  return deleteGroup(userId, groupId)
}

/** Every group with its owner — shared selector + edit dialog props (page.tsx). */
export { listGroups } from "@/lib/db/repos/task-groups"

/**
 * Snapshot the ACTIVE personIds of a group at assign time (design D10).
 * Shared: any supervisor can assign by any group; only existence is checked.
 * Require at least one active member — assigning a group whose people are
 * all inactive must fail without assigning anything.
 */
export async function resolveGroupPersonIds(groupId: string): Promise<string[]> {
  const group = await getGroupById(groupId)
  if (!group) throw new Error("El grupo no existe.")
  const activePersonIds = await resolveGroupActivePersonIds(groupId)
  if (activePersonIds.length === 0) throw new Error("El grupo no tiene miembros activos.")
  return activePersonIds
}