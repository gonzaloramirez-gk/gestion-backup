import { isAuthorizedCronRequest, refreshPeopleForceIfStale } from "@/lib/services/peopleforce"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * Refresco forzado del espejo de licencias de PeopleForce (fallback del
 * worker de la VPS + invocación manual). SHALL requerir CRON_SECRET (REQ-8):
 * sin secret o con token inválido → 401 (fail closed, sin fallback dev).
 * La key PEOPLEFORCE_API_KEY vive solo en env del server — nunca al client.
 */
export async function GET(request: Request): Promise<Response> {
  if (!isAuthorizedCronRequest(request)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 })
  }
  const result = await refreshPeopleForceIfStale({}, true)
  return Response.json({ ok: true, ...result })
}

export async function POST(request: Request): Promise<Response> {
  return GET(request)
}