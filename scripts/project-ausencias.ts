/**
 * Proyección de ausencias a `auth_custom.ausencias` — corrida manual.
 *
 * Por defecto corre en SHADOW (`AUSENCIAS_MODE` sin definir): calcula y reporta
 * lo que haría, sin escribir. Para publicar de verdad:
 *
 *   AUSENCIAS_MODE=live npx tsx scripts/project-ausencias.ts
 *
 * La ventana es de 7 días por defecto (lo que empieza dentro de esos días o
 * está en curso). `--days=N` la cambia.
 *
 * USO
 *   npx tsx scripts/project-ausencias.ts
 *   npx tsx scripts/project-ausencias.ts --days=14
 *   npx tsx scripts/project-ausencias.ts --live
 */
import { readFileSync } from "node:fs"

import { projectWindow, projectionMode } from "../lib/services/ausencias"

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

async function main(): Promise<void> {
  loadLocalEnv()
  const args = process.argv.slice(2)
  if (args.includes("--live")) process.env.AUSENCIAS_MODE = "live"

  // Este feature escribe en `auth_custom.ausencias`, que solo existe en
  // Supabase. Si el shell no definió DB_DRIVER, se asume supabase para esta
  // corrida; si está en `libsql` explícito, se rechaza en vez de ignorarlo.
  const driver = (process.env.DB_DRIVER ?? "").trim().toLowerCase()
  if (driver === "libsql") {
    console.error(
      "DB_DRIVER=libsql: la proyección escribe en auth_custom.ausencias (solo Postgres).\n" +
        "Corré con DB_DRIVER=supabase, o quitá DB_DRIVER del entorno para que el script use Supabase.",
    )
    process.exit(2)
  }
  if (driver === "") {
    process.env.DB_DRIVER = "supabase"
    console.log("DB_DRIVER no estaba definido: usando supabase para esta corrida.")
  }

  const daysArg = args.find((arg) => arg.startsWith("--days="))
  const days = daysArg ? Number(daysArg.slice("--days=".length)) : 7
  if (!Number.isInteger(days) || days < 1 || days > 90) {
    console.error("--days debe ser un entero entre 1 y 90")
    process.exit(2)
  }

  const mode = projectionMode()
  console.log(`MODO: ${mode === "live" ? "LIVE (escribe)" : "SHADOW (no escribe)"}`)
  const report = await projectWindow({ days })
  const okLabel = mode === "live" ? "publicadas" : "a publicar"

  const line = (label: string, s: typeof report.manual) =>
    `  ${label.padEnd(12)} personas ${String(s.persons).padStart(3)} · filas ${String(s.rows).padStart(3)} · ${okLabel.padEnd(10)} ${String(s.published).padStart(3)} · fallidas ${String(s.failed).padStart(2)} · canceladas ${String(s.cancelled).padStart(2)} · salteadas ${String(s.skipped).padStart(2)}`

  console.log(`VENTANA: ${report.from} .. ${report.to}`)
  console.log(line("vacaciones", report.vacation))
  console.log(line("peopleforce", report.peopleforce))
  console.log(line("manual", report.manual))

  const failed = report.vacation.failed + report.peopleforce.failed + report.manual.failed
  if (failed > 0) {
    console.error(`\n${failed} fila(s) fallaron. Revisar last_error en ausencias_meta.`)
    process.exit(1)
  }
}

main().catch((error) => {
  console.error("PROJECT-AUSENCIAS FAIL -", error instanceof Error ? error.message : error)
  process.exit(1)
})
