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
import { getDataVersion } from "@/lib/db/repos/tasks-switch"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export async function GET(): Promise<Response> {
  await requireAuth()
  // CAPA 1: UNA sola query — getDataVersion ya trae el MAX(last_synced_at)
  // de tasks como primer segmento (formato sheets|deliveries|lastDelivery),
  // así que el legacy lastSyncedAt se deriva sin el segundo SELECT.
  const dataVersion = await getDataVersion()
  const sheets = dataVersion.split("|")[0] ?? "-"
  const lastSyncedAt = sheets === "-" ? null : sheets
  return Response.json({ lastSyncedAt, dataVersion })
}
