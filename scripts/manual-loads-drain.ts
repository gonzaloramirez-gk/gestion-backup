/**
 * Drain de la cola de cargas manuales — una corrida o modo watch (debug/ops).
 *
 * El push real lo hace el worker (`scripts/sync-worker.ts`, timer propio de
 * 30s sin ventana laboral). Este script existe para:
 *   - probar el push en local sin levantar el worker entero;
 *   - ver por qué una fila quedó pendiente (`--once` del worker también
 *     arrastra el sync pesado de planillas; esto no).
 *
 * ⚠ Sin esto (o sin el worker) una carga queda `pending` y la planilla NO
 * recibe nada. Es a propósito: el web nunca llama a Google.
 *
 * Uso:
 *   npm run sync:manual-loads          # una corrida
 *   npm run sync:manual-loads:watch    # cada 15s (dejar en otra terminal)
 *
 * Sin GOOGLE_SHEETS_* imprime el error de configuración y NO reclama filas:
 * los pendientes quedan intactos, sin quemar reintentos.
 */
import { getDb } from "../lib/db/connection"
import { drainManualLoadsSync } from "../lib/services/manual-loads-sync"

const WATCH = process.argv.includes("--watch")
const WATCH_MS_RAW = Number(process.env.MANUAL_LOADS_WATCH_MS ?? 15_000)
const WATCH_MS = Number.isFinite(WATCH_MS_RAW) && WATCH_MS_RAW > 0 ? WATCH_MS_RAW : 15_000

async function runOnce(): Promise<void> {
  const summary = await drainManualLoadsSync()
  if (summary.claimed === 0 && !summary.error && !WATCH) {
    console.log("nada pendiente")
    return
  }
  console.log(JSON.stringify(summary, null, 2))
  if (summary.error) process.exitCode = 1
}

async function main(): Promise<void> {
  await getDb()
  await runOnce()
  if (!WATCH) return
  console.log(`[watch] cada ${WATCH_MS}ms — Ctrl+C para cortar`)
  setInterval(() => void runOnce().catch((error) => console.error(error)), WATCH_MS)
}

void main()
