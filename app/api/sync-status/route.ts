/**
 * Cheap "did anything change?" endpoint for the dashboard auto-refresh.
 * Returns the most recent successful sheet sync timestamp; the client
 * compares it and calls router.refresh() only when it changes.
 */
import { requireAuth } from "@/lib/auth-guard"
import { getUserById } from "@/lib/db/repos/users"
import { getLastSyncedAt } from "@/lib/db/repos/tasks"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export async function GET(): Promise<Response> {
  const userId = await requireAuth()
  const user = await getUserById(userId)
  const lastSyncedAt = await getLastSyncedAt(userId, user?.role === "pm")
  return Response.json({ lastSyncedAt })
}
