/**
 * Cheap "did anything change?" endpoint for the live SyncWatcher.
 * Returns the most recent successful sheet sync timestamp (legacy field,
 * kept for backward compatibility) PLUS the combined dataVersion
 * (sheets sync AND Supabase deliveries — see getDataVersion): the client
 * compares the version and calls router.refresh() only when it changes.
 *
 * Read-only: never triggers a sync, never revalidates, no secrets involved
 * (session-gated like any other supervisor route).
 */
import { requireAuth } from "@/lib/auth-guard"
import { getDataVersion, getLastSyncedAt } from "@/lib/db/repos/tasks"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export async function GET(): Promise<Response> {
  await requireAuth()
  const [lastSyncedAt, dataVersion] = await Promise.all([getLastSyncedAt(), getDataVersion()])
  return Response.json({ lastSyncedAt, dataVersion })
}
