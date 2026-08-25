/**
 * Server-side core for task-group CRUD.
 *
 * Extracted from the `"use server"` action wrappers so the supervisor-only
 * guard can be unit-tested without a Next request context (same pattern as
 * reorder-core.ts). The actions in `lib/actions/daily-tasks.ts` call these
 * and then revalidate — the guard below is therefore enforced server-side,
 * not only in the UI (spec: PM rejected with no DB effect).
 */
import { getUserById } from "@/lib/db/repos/users"
import type { GroupWithMembers } from "@/lib/db/repos/task-groups"
import {
  createGroupForUser,
  deleteGroupForUser,
  updateGroupForUser,
  type CreateGroupInput,
  type UpdateGroupPatch,
} from "@/lib/services/task-groups"
import { runActionResult, type ActionResult } from "./result"

export async function createGroupCore(userId: string, input: CreateGroupInput): Promise<ActionResult<GroupWithMembers>> {
  const user = await getUserById(userId)
  if (!user || user.role !== "supervisor") {
    return { ok: false, error: "Solo los supervisores pueden administrar grupos." }
  }
  return runActionResult(() => createGroupForUser(userId, input))
}

export async function updateGroupCore(
  userId: string,
  groupId: string,
  patch: UpdateGroupPatch,
): Promise<ActionResult<null>> {
  const user = await getUserById(userId)
  if (!user || user.role !== "supervisor") {
    return { ok: false, error: "Solo los supervisores pueden administrar grupos." }
  }
  return runActionResult(async () => {
    await updateGroupForUser(userId, groupId, patch)
    return null
  })
}

export async function deleteGroupCore(userId: string, groupId: string): Promise<ActionResult<null>> {
  const user = await getUserById(userId)
  if (!user || user.role !== "supervisor") {
    return { ok: false, error: "Solo los supervisores pueden administrar grupos." }
  }
  return runActionResult(async () => {
    const deleted = await deleteGroupForUser(userId, groupId)
    if (!deleted) throw new Error("El grupo no existe o no te pertenece.")
    return null
  })
}