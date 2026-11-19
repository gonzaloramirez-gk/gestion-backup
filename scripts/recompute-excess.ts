/**
 * Recomputa los agregados de plataforma (incluidos los buckets de exceso) para
 * un rango de días ART. One-off operativo: se corre a mano cuando cambia una
 * regla del motor y el histórico ya persistido quedó con el criterio viejo.
 *
 * USO
 *   npx tsx scripts/recompute-excess.ts --from=2026-11-16 --to=2026-11-19
 *   npx tsx scripts/recompute-excess.ts --from=2026-11-17 --to=2026-11-17 --schema=<uuid>
 *
 * Sin `--schema` recorre todas las iniciativas activas. Máximo 31 días por
 * corrida: esto reescribe agregados, no es un backfill histórico.
 *
 * QUÉ TOCA
 * `recomputeDeliveryDailyDrizzle` re-lee el crudo ya sincronizado y reescribe
 * `initiative_delivery_daily`, `initiative_delivery_projection`,
 * `initiative_daily_gap_stats` y `gap_excess_buckets` de esas fechas. Es
 * idempotente: correrlo dos veces no cambia nada.
 */
import { readFileSync } from "node:fs"

import { listActiveInitiatives } from "../lib/db/repos/initiatives-switch"
import { recomputeDeliveryDailyDrizzle } from "../lib/db/repos/initiative-delivery-projection-drizzle"

function loadLocalEnv(): void {
  let raw: string
  try {
    raw = readFileSync(".env.local", "utf8")
  } catch {
    return
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const i = trimmed.indexOf("=")
    if (i === -1) continue
    const key = trimmed.slice(0, i).trim()
    if (process.env[key] !== undefined) continue
    process.env[key] = trimmed
      .slice(i + 1)
      .trim()
      .replace(/^["']|["']$/g, "")
  }
}

function parseDateArg(args: string[], name: string): string {
  const prefix = `--${name}=`
  const value = args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length) ?? ""
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    console.error(`Falta --${name}=YYYY-MM-DD`)
    process.exit(2)
  }
  return value
}

function datesBetween(from: string, to: string): string[] {
  const start = Date.parse(`${from}T00:00:00Z`)
  const end = Date.parse(`${to}T00:00:00Z`)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    console.error("Rango inválido: --to tiene que ser >= --from")
    process.exit(2)
  }
  const out: string[] = []
  for (let ms = start; ms <= end; ms += 86_400_000) {
    out.push(new Date(ms).toISOString().slice(0, 10))
  }
  if (out.length > 31) {
    console.error(`Rango de ${out.length} días: el máximo es 31.`)
    process.exit(2)
  }
  return out
}

async function main(): Promise<void> {
  loadLocalEnv()
  const args = process.argv.slice(2)

  const driver = (process.env.DB_DRIVER ?? "").trim().toLowerCase()
  if (driver === "libsql") {
    console.error("Este script recomputa la proyección de Supabase. Corré con DB_DRIVER=supabase.")
    process.exit(2)
  }
  if (driver === "") process.env.DB_DRIVER = "supabase"

  const from = parseDateArg(args, "from")
  const to = parseDateArg(args, "to")
  const dates = datesBetween(from, to)

  const schemaArg = args.find((arg) => arg.startsWith("--schema="))?.slice("--schema=".length)
  const schemas = schemaArg
    ? [{ schemaId: schemaArg, name: schemaArg }]
    : (await listActiveInitiatives()).map((item) => ({ schemaId: item.schema_id, name: item.name }))

  console.log(`Fechas: ${dates.join(", ")}`)
  console.log(`Iniciativas: ${schemas.length}`)
  console.log("")

  for (const schema of schemas) {
    const started = Date.now()
    try {
      await recomputeDeliveryDailyDrizzle(schema.schemaId, dates)
      console.log(`OK   ${schema.name} (${schema.schemaId}) — ${Date.now() - started} ms`)
    } catch (error) {
      console.error(
        `FAIL ${schema.name} (${schema.schemaId}):`,
        error instanceof Error ? error.message : error,
      )
    }
  }
}

main().catch((error) => {
  console.error("RECOMPUTE FAIL -", error instanceof Error ? error.message : error)
  process.exit(1)
})
