/**
 * Server-side core for reordering the daily-task bank.
 *
 * Extracted from the `"use server"` action wrapper so it can be unit-tested
 * without a Next request context (cookies() / revalidatePath). The action in
 * `lib/actions/daily-tasks.ts` calls this and then revalidates the affected
 * paths — the guard below is therefore enforced server-side, not only in the
 * UI (REQ-4).
 */
import { getUserById } from "@/lib/db/repos/users-switch"
import { reorderTaskBankForUser } from "@/lib/services/daily-tasks"
import { runActionResult, type ActionResult } from "./result"

export type ReorderDirection = "up" | "down"

export async function reorderBankTasksCore(
  userId: string,
  taskId: string,
  direction: ReorderDirection,
): Promise<ActionResult<null>> {
  const user = await getUserById(userId)
  if (!user || user.role !== "supervisor") {
    return { ok: false, error: "Solo los supervisores pueden reordenar el banco." }
  }
  return runActionResult(async () => {
    await reorderTaskBankForUser(userId, taskId, direction)
    return null
  })
}
