/**
 * Fuerza el parte diario de guardia para una fecha ART (default: hoy).
 * Solo para uso manual/operativo dentro del contenedor del worker (VPS):
 *   npx tsx scripts/daily-guardia-once.ts [YYYY-MM-DD]
 *
 * Es idempotente: si el día ya quedó posteado, informa already-posted y no
 * duplica el mensaje en Slack.
 */
import { toArgDate } from "../lib/domain/date"
import { runDailyGuardiaForDate } from "../lib/services/daily-guardia"

async function main(): Promise<void> {
  const arg = process.argv[2]
  const date =
    arg && /^\d{4}-\d{2}-\d{2}$/.test(arg) ? arg : toArgDate(new Date().toISOString())
  const result = await runDailyGuardiaForDate(date)
  console.log(`[daily-guardia-once] ${JSON.stringify(result)}`)
  process.exit(result.status === "posted" || result.status === "already-posted" ? 0 : 1)
}

main().catch((error) => {
  console.error("[daily-guardia-once] fatal:", error instanceof Error ? error.message : error)
  process.exit(1)
})
