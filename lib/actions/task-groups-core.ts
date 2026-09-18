/**
 * Server-side core for task-group CRUD.
 *
 * Extracted from the `"use server"` action wrappers so the supervisor-only
 * guard can be unit-tested without a Next request context (same pattern as
 * reorder-core.ts). The actions in `lib/actions/daily-tasks.ts` call these
 * and then revalidate — the guard below is therefore enforced server-side,
 * not only in the UI (spec: PM rejected with no DB effect).
 */
import { getUserById } from "@/lib/db/repos/users-switch"
import type { GroupWithMembers } from "@/lib/db/repos/task-groups-switch"
import {
  createGroupForUser,
  deleteGroupForUser,
  updateGroupForUser,
  type CreateGroupInput,
  type UpdateGroupPatch,
} from "@/lib/services/task-groups"
import {
  getWeekendRosterForDate,
  type WeekendRoster,
} from "@/lib/services/weekend-groups-sync"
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
    await updateGroupForUser(groupId, patch)
    return null
  })
}

/**
 * Single-day guardias roster for the in-modal group sync (read-only —
 * matched vs unrecognized ids). Supervisor-only like the other group cores;
 * an invalid date surfaces as an error, an empty day as two empty lists.
 */
export async function getWeekendRosterCore(
  userId: string,
  date: string,
): Promise<ActionResult<WeekendRoster>> {
  const user = await getUserById(userId)
  if (!user || user.role !== "supervisor") {
    return { ok: false, error: "Solo los supervisores pueden administrar grupos." }
  }
  return runActionResult(() => getWeekendRosterForDate(date))
}

export async function deleteGroupCore(userId: string, groupId: string): Promise<ActionResult<null>> {
  const user = await getUserById(userId)
  if (!user || user.role !== "supervisor") {
    return { ok: false, error: "Solo los supervisores pueden administrar grupos." }
  }
  return runActionResult(async () => {
    const deleted = await deleteGroupForUser(groupId)
    if (!deleted) throw new Error("El grupo no existe.")
    return null
  })
}