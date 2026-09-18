/**
 * Task groups service — use cases over the task-groups repo.
 *
 * Invariants live here (design D3/D10): non-empty unique names, ≥1 real
 * member, and active-person resolution at assign time. Groups are SHARED:
 * every supervisor can list, assign by, rename, edit members of, and delete
 * ANY group. The supervisor-only gate lives in task-groups-core (role check);
 * this layer adds the user-facing rules. The repo stays pure SQL; this layer
 * adds validation.
 */
import { queryOne } from "@/lib/db/query-switch"
import { getPersonById } from "@/lib/db/repos/people-switch"
import {
  createGroup,
  deleteGroup,
  getGroupById,
  resolveGroupActivePersonIds,
  setGroupMembers,
  updateGroupName,
  type GroupWithMembers,
} from "@/lib/db/repos/task-groups-switch"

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
    await setGroupMembers(groupId, personIds)
    const group = await getGroupById(groupId)
    if (!group) throw new Error("El grupo no existe.")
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

/**
 * Rename and/or replace members of ANY group (shared editing — any
 * supervisor can edit any group; the supervisor-only gate lives in
 * task-groups-core). The rename duplicate check is scoped to the GROUP'S
 * owner namespace (UNIQUE(owner_user_id, name)): two supervisors may reuse
 * the same name, but one owner can never hold two groups with the same name.
 * UNIQUE races (pre-check vs write) surface as the same Spanish error.
 */
export async function updateGroupForUser(groupId: string, patch: UpdateGroupPatch): Promise<void> {
  const group = await getGroupById(groupId)
  if (!group) throw new Error("El grupo no existe.")

  if (patch.name !== undefined) {
    const name = patch.name.trim()
    if (!name) throw new Error("El nombre del grupo es obligatorio.")
    const duplicate = await queryOne<{ id: string }>(
      "SELECT id FROM task_groups WHERE owner_user_id = ? AND name = ? AND id != ?",
      [group.ownerUserId, name, groupId],
    )
    if (duplicate) throw new Error("Ya existe un grupo con ese nombre.")
    try {
      const renamed = await updateGroupName(groupId, name)
      if (!renamed) throw new Error("El grupo no existe.")
    } catch (error) {
      const message = error instanceof Error ? error.message : ""
      if (message.includes("UNIQUE constraint failed")) {
        throw new Error("Ya existe un grupo con ese nombre.")
      }
      throw error
    }
  }

  if (patch.personIds !== undefined) {
    const personIds = [...new Set(patch.personIds.filter(Boolean))]
    if (personIds.length === 0) throw new Error("Elegí al menos una persona para el grupo.")
    for (const personId of personIds) {
      const person = await getPersonById(personId)
      if (!person) throw new Error(`La persona ${personId} no existe.`)
    }
    await setGroupMembers(groupId, personIds)
  }
}

/** Delete ANY group (CASCADE removes members; assignments untouched). */
export async function deleteGroupForUser(groupId: string): Promise<boolean> {
  return deleteGroup(groupId)
}

/** Every group with its owner — shared selector + edit dialog props (page.tsx). */
export { listGroups } from "@/lib/db/repos/task-groups-switch"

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