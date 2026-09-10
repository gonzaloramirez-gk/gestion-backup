/**
 * Fuerza el parte diario de guardia para una fecha ART (default: hoy).
 * Solo para uso manual/operativo dentro del contenedor del worker (VPS):
 *   npx tsx scripts/daily-guardia-once.ts [YYYY-MM-DD] [--force]
 *
 * Es idempotente: si el día ya quedó posteado, informa already-posted y no
 * duplica el mensaje en Slack. Con --force se borra la fila del día y se
 * vuelve a generar y postear (útil para corregir un parte ya enviado).
 */
import { toArgDate } from "../lib/domain/date"
import { deleteDailyGuardiaPost } from "../lib/db/repos/daily-guardia"
import { runDailyGuardiaForDate } from "../lib/services/daily-guardia"

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const force = args.includes("--force")
  const dateArg = args.find((arg) => /^\d{4}-\d{2}-\d{2}$/.test(arg))
  const date = dateArg ?? toArgDate(new Date().toISOString())
  if (force) await deleteDailyGuardiaPost(date)
  const result = await runDailyGuardiaForDate(date)
  console.log(`[daily-guardia-once] ${JSON.stringify(result)}`)
  process.exit(result.status === "posted" || result.status === "already-posted" ? 0 : 1)
}

main().catch((error) => {
  console.error("[daily-guardia-once] fatal:", error instanceof Error ? error.message : error)
  process.exit(1)
})
