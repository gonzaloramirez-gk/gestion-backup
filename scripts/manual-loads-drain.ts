/**
 * Drain de la cola de cargas manuales — UNA corrida (debug/ops).
 *
 * El push real lo hace el worker (`scripts/sync-worker.ts`, timer propio de
 * 30s sin ventana laboral). Este script existe para dos casos:
 *   - probar el push en local sin levantar el worker entero;
 *   - ver por qué una fila quedó pendiente (`--once` del worker también
 *     arrastra el sync pesado de planillas; esto no).
 *
 * Uso (lee .env.local si existe):
 *   npm run sync:manual-loads
 *
 * Sin GOOGLE_SHEETS_* imprime el error de configuración y NO reclama filas:
 * los pendientes quedan intactos, sin quemar reintentos.
 */
import { getDb } from "../lib/db/connection"
import { drainManualLoadsSync } from "../lib/services/manual-loads-sync"

async function main(): Promise<void> {
  await getDb()
  const summary = await drainManualLoadsSync()
  console.log(JSON.stringify(summary, null, 2))
  if (summary.error) process.exitCode = 1
}

void main()
