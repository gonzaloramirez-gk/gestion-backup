/**
 * Repite el parte de una fecha en otra, con el texto EXACTO (mismo dato curioso).
 * Uso operativo puntual (feriado 2026-10-12):
 *   npx tsx scripts/daily-guardia-repeat.ts 2026-10-13 2026-10-14 [--force]
 *
 * - Lee el post origen (debe estar posted con renderedText).
 * - Borra la fila destino solo con --force (si ya salió con otro texto).
 * - Reclama el destino con la rotación corregida (feriados) y postea el texto
 *   origen verbatim a Slack, reutilizando su funFactId (el use_count sube +1,
 *   correcto: el dato se usó dos veces).
 * - Idempotente: si el destino ya está posted, informa already-posted y no duplica.
 */
import {
  claimDailyGuardiaPost,
  completeDailyGuardiaPost,
  deleteDailyGuardiaPost,
  getDailyGuardiaPost,
} from "../lib/db/repos/daily-guardia"
import {
  DAILY_GUARDIA_ANCHOR,
  DAILY_GUARDIA_CHANNEL_ID,
  postDailyGuardiaToSlack,
  resolveDailyGuardia,
} from "../lib/services/daily-guardia"
import { getHolidaysSet } from "../lib/services/holidays"
import { FALLBACK_DATASET } from "../lib/domain/holidays"

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const force = args.includes("--force")
  const dates = args.filter((a) => /^\d{4}-\d{2}-\d{2}$/.test(a))
  if (dates.length < 2) {
    console.error("Uso: npx tsx scripts/daily-guardia-repeat.ts <origen> <destino> [--force]")
    process.exit(1)
  }
  const [sourceDate, targetDate] = dates

  const source = await getDailyGuardiaPost(sourceDate)
  if (!source || source.status !== "posted" || !source.renderedText) {
    console.error(`[repeat] origen ${sourceDate} sin post válido (status=${source?.status ?? "missing"})`)
    process.exit(1)
  }

  const existingTarget = await getDailyGuardiaPost(targetDate)
  if (existingTarget?.status === "posted" && !force) {
    console.log(`[repeat] ${JSON.stringify({ ran: false, date: targetDate, status: "already-posted" })}`)
    process.exit(0)
  }
  if (force) await deleteDailyGuardiaPost(targetDate)

  let holidays: Set<string>
  try {
    holidays = await getHolidaysSet(DAILY_GUARDIA_ANCHOR, targetDate)
  } catch {
    holidays = new Set(
      FALLBACK_DATASET.filter((h) => h.date >= DAILY_GUARDIA_ANCHOR && h.date <= targetDate).map((h) => h.date),
    )
  }
  const selection = resolveDailyGuardia(targetDate, holidays)
  if (!selection) {
    console.error(`[repeat] destino ${targetDate} no es día laborable (feriado/finde)`)
    process.exit(1)
  }

  const claimed =
    (await getDailyGuardiaPost(targetDate)) ??
    (await claimDailyGuardiaPost({
      calendarDate: targetDate,
      businessDayIndex: selection.businessDayIndex,
      supersGroupKey: selection.supersGroupKey,
      supersLabel: selection.supersLabel,
      ignawebGroupKey: selection.ignawebGroupKey,
      ignawebLabel: selection.ignawebLabel,
      slackChannelId: DAILY_GUARDIA_CHANNEL_ID,
      requestedBy: `repeat:${sourceDate}`,
    }))

  if (!claimed) {
    console.error(`[repeat] no se pudo reclamar el parte de ${targetDate} (lease tomado por otro proceso)`)
    process.exit(1)
  }

  if (claimed.supersLabel !== source.supersLabel || claimed.ignawebLabel !== source.ignawebLabel) {
    console.warn(
      `[repeat] grupos destino (${claimed.supersLabel} / ${claimed.ignawebLabel}) difieren del origen (${source.supersLabel} / ${source.ignawebLabel}); se postea igual el texto origen verbatim`,
    )
  }

  const ts = await postDailyGuardiaToSlack(DAILY_GUARDIA_CHANNEL_ID, source.renderedText)
  await completeDailyGuardiaPost(targetDate, {
    ok: true,
    slackTs: ts,
    funFactId: source.funFactId,
    renderedText: source.renderedText,
  })
  console.log(`[repeat] ${JSON.stringify({ ran: true, date: targetDate, status: "posted", ts, from: sourceDate })}`)
  process.exit(0)
}

main().catch((error) => {
  console.error("[repeat] fatal:", error instanceof Error ? error.message : error)
  process.exit(1)
})
