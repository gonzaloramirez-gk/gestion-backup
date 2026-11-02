/**
 * Recalcula `initiative_daily_gap_stats` CON cobertura cross-iniciativa.
 *
 * Problema que corrige (2026-10-28): el agregado diario se calculaba por
 * iniciativa y sin saber que la persona estaba trabajando en otra. Daniel
 * Camargo mostraba 3 h 4 m de bache el 2026-10-21 en 1P Legacy cuando el bache
 * real (descontando su rotación por M6/Captcha) era 28 min. Ese número lo
 * consume `/analytics` y `GET /api/analytics/daily` — la API de RRHH.
 *
 * Qué hace: por cada día del rango, lee TODAS las entregas de ese día (todas
 * las iniciativas), arma la cobertura por (día, usuario) y reescribe el bache
 * de cada (día, iniciativa, usuario) descontando el trabajo de las otras.
 * Después refresca `initiative_user_metrics` de las iniciativas tocadas.
 *
 * Idempotente: se puede correr las veces que haga falta.
 *
 * Uso:
 *   Dry run (default, no escribe):
 *     node --env-file-if-exists=.env.local --import tsx scripts/recompute-gap-stats.ts --from=2026-10-01 --to=2026-10-28
 *   Aplicar:
 *     ... --apply
 *   Últimos N días (incluye hoy):
 *     ... --days=30 --apply
 *
 * Con TURSO_DATABASE_URL/AUTH_TOKEN apunta a producción; sin ellas, al
 * data/tracker.db local.
 */
import { addDays, toArgDate } from "../lib/domain/date"
import { query } from "../lib/db/query"
import { recomputeInitiativeGapStatsForDates } from "../lib/db/repos/initiatives"
import { refreshInitiativeMetrics } from "../lib/services/initiative-metrics"

const APPLY = process.argv.includes("--apply")

function arg(name: string): string | null {
  const hit = process.argv.find((value) => value.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : null
}

function datesToProcess(): string[] {
  const from = arg("from")
  const to = arg("to") ?? from
  if (from) {
    const out: string[] = []
    let cursor = from
    while (cursor <= to!) {
      out.push(cursor)
      cursor = addDays(cursor, 1)
      if (out.length > 400) throw new Error("Rango demasiado grande (>400 días): partilo en tramos")
    }
    return out
  }
  const days = Number(arg("days") ?? 30)
  if (!Number.isFinite(days) || days <= 0) throw new Error("Usá --from/--to o --days=N")
  const today = toArgDate(new Date().toISOString())
  return Array.from({ length: days }, (_, i) => addDays(today, -(days - 1 - i)))
}

type Totals = { before: number; after: number }

async function dayTotals(artDate: string): Promise<{ rows: number; schemas: number; seconds: number }> {
  const [deliveries, stats] = await Promise.all([
    query<{ n: number; s: number }>(
      "SELECT COUNT(*) AS n, COUNT(DISTINCT schema_id) AS s FROM initiative_deliveries WHERE art_date = ?",
      [artDate],
    ),
    query<{ total: number }>(
      "SELECT COALESCE(SUM(bache_seconds), 0) AS total FROM initiative_daily_gap_stats WHERE art_date = ?",
      [artDate],
    ),
  ])
  return {
    rows: Number(deliveries[0]?.n ?? 0),
    schemas: Number(deliveries[0]?.s ?? 0),
    seconds: Number(stats[0]?.total ?? 0),
  }
}

async function main(): Promise<void> {
  const dates = datesToProcess()
  const totals: Totals = { before: 0, after: 0 }
  const schemas = new Set<string>()
  console.log(`[recompute-gap-stats] ${dates.length} día(s) · modo ${APPLY ? "APLICAR" : "DRY RUN"}`)

  for (const date of dates) {
    const before = await dayTotals(date)
    if (before.rows === 0) {
      console.log(`  ${date}  sin entregas`)
      continue
    }
    totals.before += before.seconds
    if (!APPLY) {
      console.log(`  ${date}  ${before.rows} entregas · ${before.schemas} iniciativas · bache actual ${Math.round(before.seconds / 60)} min`)
      continue
    }
    const result = await recomputeInitiativeGapStatsForDates([date])
    for (const schemaId of result.schemas) schemas.add(schemaId)
    const after = await dayTotals(date)
    totals.after += after.seconds
    console.log(
      `  ${date}  ${before.rows} entregas · bache ${Math.round(before.seconds / 60)} → ${Math.round(after.seconds / 60)} min · ${result.rows} filas`,
    )
  }

  if (!APPLY) {
    console.log(`\n[recompute-gap-stats] dry run: nada escrito. Total bache actual ${Math.round(totals.before / 60)} min`)
    return
  }

  console.log(`\n[recompute-gap-stats] bache total ${Math.round(totals.before / 60)} → ${Math.round(totals.after / 60)} min`)
  console.log(`[recompute-gap-stats] refrescando métricas de ${schemas.size} iniciativa(s)…`)
  for (const schemaId of schemas) {
    try {
      await refreshInitiativeMetrics(schemaId)
    } catch (error) {
      console.warn(`  ${schemaId}: métricas no refrescadas (${error instanceof Error ? error.message : error})`)
    }
  }
  console.log("[recompute-gap-stats] listo")
}

main().catch((error) => {
  console.error("[recompute-gap-stats] FATAL:", error instanceof Error ? error.message : error)
  process.exit(1)
})
