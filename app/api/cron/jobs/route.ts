import { listSyncJobNames, runSyncJobByName } from "@/lib/services/sync-jobs"
import { acquireJobLease, releaseJobLease } from "@/lib/services/job-lease"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"
export const maxDuration = 300

/**
 * Runner genérico de jobs del registro (Supabase Cron → Vercel).
 *
 * Cada job mantiene su propia guarda `isDue` (ventana laboral, cadencia, día),
 * así que la cadencia real la sigue decidiendo el cron y el job solo ejecuta
 * cuando corresponde. El lease por job en `sync_state` evita que dos corridas
 * del mismo job se pisen cuando Vercel escala instancias.
 *
 * Body/query: { job?: string } o { jobs?: string[] }.
 * Protegido por CRON_SECRET.
 *
 * Excluidos a propósito:
 * - `manual-loads`: vive en el VPS junto a Soketi (drain a Google Sheets).
 * - `supabase`: tiene su propio endpoint (`/api/sync/platform`).
 */
const MAX_JOBS_PER_CALL = 5
const VPS_ONLY = new Set(["manual-loads"])
const HANDLED_ELSEWHERE = new Set(["supabase"])

function authorized(request: Request): boolean {
  const expected = process.env.CRON_SECRET
  const provided =
    request.headers.get("x-cron-secret") ??
    request.headers.get("authorization")?.replace(/^Bearer\s+/i, "")
  return expected ? provided === expected : process.env.NODE_ENV !== "production"
}

function validJobNames(): string[] {
  return listSyncJobNames().filter((name) => !VPS_ONLY.has(name) && !HANDLED_ELSEWHERE.has(name))
}

async function handle(request: Request): Promise<Response> {
  if (!authorized(request)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 })
  }

  const url = new URL(request.url)
  const body = (await request.json().catch(() => ({}))) as { job?: unknown; jobs?: unknown }

  const requested: string[] = []
  const push = (value: unknown) => {
    if (typeof value === "string" && value.trim() !== "") requested.push(value.trim())
  }
  push(url.searchParams.get("job"))
  if (Array.isArray(body.jobs)) body.jobs.forEach(push)
  push(body.job)

  const allowed = new Set(validJobNames())
  const names = [...new Set(requested)].filter((name) => allowed.has(name)).slice(0, MAX_JOBS_PER_CALL)
  if (names.length === 0) {
    return Response.json(
      {
        ok: false,
        error: "Sin jobs válidos.",
        valid: validJobNames().sort(),
      },
      { status: 400 },
    )
  }

  const started = Date.now()
  const results: Array<Record<string, unknown>> = []

  for (const name of names) {
    const itemStarted = Date.now()
    const lease = await acquireJobLease(name)
    if (!lease) {
      results.push({ name, ok: true, skipped: "locked", ms: Date.now() - itemStarted })
      continue
    }
    try {
      const result = await runSyncJobByName(name)
      results.push({
        ...result,
        skipped: result.due ? undefined : "not-due",
        ms: Date.now() - itemStarted,
      })
    } finally {
      await releaseJobLease(lease).catch(() => undefined)
    }
  }

  return Response.json({
    ok: results.every((result) => result.ok !== false),
    ms: Date.now() - started,
    results,
  })
}

export async function POST(request: Request): Promise<Response> {
  return handle(request)
}

export async function GET(request: Request): Promise<Response> {
  return handle(request)
}
