/**
 * Cheap "did anything change?" endpoint for the dashboard auto-refresh.
 * Returns the most recent successful sheet sync timestamp (any task — sync
 * is global now); the client compares it and calls router.refresh() only
 * when it changes.
 */
import { requireAuth } from "@/lib/auth-guard"
import { getLastSyncedAt } from "@/lib/db/repos/tasks"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export async function GET(): Promise<Response> {
  await requireAuth()
  const lastSyncedAt = await getLastSyncedAt()
  return Response.json({ lastSyncedAt })
}
