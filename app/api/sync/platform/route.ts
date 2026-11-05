import {
  isValidSchemaId,
  refreshGapStatsCoverage,
  syncInitiativeDeliveries,
} from "@/lib/services/supabase-sync"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"
export const maxDuration = 300

/**
 * Endpoint de sync automático de iniciativas de plataforma.
 *
 * Lo llama Supabase Cron (pg_cron + pg_net) cada N minutos. A diferencia del
 * worker VPS, no mantiene estado entre invocaciones: el motor decide ventana vs
 * full walk con su propio criterio, y las agregaciones son idempotentes.
 *
 * Body: { schemaIds?: string[] }. Si no viene, usa SYNC_TEST_SCHEMA_IDS
 * (coma-separado). El límite por llamada evita que una corrida se pase del
 * maxDuration de la función.
 *
 * Protegido por CRON_SECRET. Sin CRON_SECRET configurado solo responde fuera de
 * producción, igual que /api/cron/sync.
 */
const MAX_PER_CALL = 10

function authorized(request: Request): boolean {
  const expected = process.env.CRON_SECRET
  const provided =
    request.headers.get("x-cron-secret") ??
    request.headers.get("authorization")?.replace(/^Bearer\s+/i, "")
  return expected ? provided === expected : process.env.NODE_ENV !== "production"
}

async function handle(request: Request): Promise<Response> {
  if (!authorized(request)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 })
  }

  const body = (await request.json().catch(() => ({}))) as { schemaIds?: unknown }
  const fromBody = Array.isArray(body.schemaIds)
    ? body.schemaIds.filter((value): value is string => typeof value === "string")
    : []
  const fromEnv = (process.env.SYNC_TEST_SCHEMA_IDS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)

  const ids = [...new Set((fromBody.length > 0 ? fromBody : fromEnv).filter(isValidSchemaId))].slice(
    0,
    MAX_PER_CALL,
  )
  if (ids.length === 0) {
    return Response.json(
      { ok: false, error: "Sin schemaIds válidos (body.schemaIds o SYNC_TEST_SCHEMA_IDS)." },
      { status: 400 },
    )
  }

  const started = Date.now()
  const touched = new Set<string>()
  const results: Array<Record<string, unknown>> = []

  for (const schemaId of ids) {
    const itemStarted = Date.now()
    try {
      const result = await syncInitiativeDeliveries(schemaId, {
        forceFull: false,
        touchedDates: touched,
      })
      results.push({
        schemaId,
        ok: true,
        name: result.name,
        fetched: result.fetched,
        upserted: result.upserted,
        skipped: result.skipped,
        ms: Date.now() - itemStarted,
      })
    } catch (error) {
      results.push({
        schemaId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        ms: Date.now() - itemStarted,
      })
    }
  }

  // Espejo del camino manual: rotación de cobertura de bache + métricas.
  await refreshGapStatsCoverage(touched, { force: false }).catch(() => undefined)

  return Response.json({
    ok: results.every((result) => result.ok === true),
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
