/**
 * Limpieza de encuestas de guardias de finde de canales viejos.
 *
 * Tras la migración al canal general único, en la base productiva quedaron
 * guardados los `weekend_polls` (+ reacciones) que el worker escaneó antes
 * desde los canales de célula. /guardias y el scan ya leen SOLO el canal
 * general (weekendGeneralChannelId()), así que esas filas solo ensucian los
 * candidatos: este script las borra.
 *
 * Dry-run por DEFECTO (no escribe nada); con --apply ejecuta el borrado. Es
 * idempotente: correrlo dos veces no rompe. NO toca asignaciones reales
 * (`weekend_assignments`) ni candidatos manuales: solo encuestas y reacciones
 * de Slack. Borra primero las reacciones (el FK no tiene ON DELETE CASCADE) y
 * después los polls.
 *
 * Uso: npx tsx scripts/purge-weekend-polls-other-channels.ts [--apply]
 *
 * Requiere las envs TURSO_DATABASE_URL / TURSO_AUTH_TOKEN del entorno destino
 * (la VPS del worker). No usar contra una base que no corresponda.
 */
import {
  deleteWeekendPollsExcept,
  listWeekendPollChannelCounts,
} from "@/lib/db/repos/weekend"
import { weekendGeneralChannelId } from "@/lib/services/slack-weekend-poll"

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply")
  const target = weekendGeneralChannelId()
  console.log(`Canal objetivo: ${target}\n`)

  let counts: Awaited<ReturnType<typeof listWeekendPollChannelCounts>>
  try {
    counts = await listWeekendPollChannelCounts()
  } catch (error) {
    // Best-effort: sin tabla (o sin conexión) no hay nada que limpiar.
    console.warn(
      "No se pudieron leer las encuestas guardadas (¿tabla sin migrar o sin conexión?).",
      error instanceof Error ? error.message : error,
    )
    return
  }

  if (counts.length === 0) {
    console.log("Nada para limpiar: no hay encuestas guardadas.")
    return
  }

  for (const row of counts) {
    const mark = row.channelId === target ? "conservar" : "BORRAR"
    console.log(
      `- ${row.channelId}: ${row.polls} encuesta(s), ${row.reactions} reacción(es) → ${mark}`,
    )
  }

  const toDelete = counts
    .filter((row) => row.channelId !== target)
    .reduce(
      (acc, row) => ({ polls: acc.polls + row.polls, reactions: acc.reactions + row.reactions }),
      { polls: 0, reactions: 0 },
    )

  if (toDelete.polls === 0) {
    console.log("\nNada para limpiar: todas las encuestas ya son del canal general.")
    return
  }

  if (!apply) {
    console.log(
      `\n[dry-run] Se borrarían ${toDelete.polls} encuesta(s) y ${toDelete.reactions} reacción(es) de otros canales.`,
    )
    console.log("Nada se escribió. Corré con --apply para ejecutar el borrado.")
    return
  }

  try {
    const deleted = await deleteWeekendPollsExcept(target)
    console.log(
      `\n[apply] Borradas ${deleted.polls} encuesta(s) y ${deleted.reactions} reacción(es) de otros canales.`,
    )
    console.log(`Canal conservado: ${target}`)
  } catch (error) {
    // Best-effort: un fallo de borrado no debe terminar en un stack crudo.
    console.error(
      "Falló el borrado:",
      error instanceof Error ? error.message : error,
    )
  }
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e)
    process.exit(1)
  },
)
