"use server"

import { getCurrentUserId } from "@/lib/auth"
import { getUserById } from "@/lib/db/repos/users-switch"
import { getMembers } from "@/lib/services/members"
import { getAllTasks } from "@/lib/services/tasks"
import type { Member, Task } from "@/lib/domain"

/**
 * Palette data for the global ⌘K (lazy: fetched on first open, never in the
 * root layout). Auth-gated like its siblings; PMs get empty lists — the PM
 * has no roster of their own (same rule the layout preload used).
 */
export async function getPaletteDataAction(): Promise<
  { ok: true; data: { members: Member[]; tasks: Task[] } } | { ok: false; error: string }
> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const user = await getUserById(userId)
  if (!user || (user.role !== "supervisor" && user.role !== "pm")) {
    return { ok: false, error: "Acción no permitida." }
  }
  if (user.role === "pm") return { ok: true, data: { members: [], tasks: [] } }
  const [members, tasks] = await Promise.all([getMembers(userId), getAllTasks()])
  return { ok: true, data: { members, tasks } }
}
