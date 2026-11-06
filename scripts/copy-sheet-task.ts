/**
 * Copia SOLO las filas de planilla de UNA tarea desde el snapshot local
 * (`data/tracker.db`) al target Postgres.
 *
 * WHY: la copia liviana salteó `task_sheet_rows` para todas las planillas. Si
 * solo se usa IgnaWeb, no hace falta subir las 336k filas de las demás: este
 * script filtra por `task_id` y copia únicamente esa tarea.
 *
 * Uso:
 *   node --env-file-if-exists=.env.local --import tsx scripts/copy-sheet-task.ts --task=<task-id>
 *
 * Es idempotente: los conflictos de la unique (task, member, date, sort_order)
 * se ignoran. Nunca escribe en el snapshot.
 */
import { createClient } from "@libsql/client"
import { sql } from "drizzle-orm"

import { getDrizzleDb, closeDrizzle } from "../lib/db/drizzle"
import { taskSheetRows } from "../lib/db/drizzle-schema"
import { TRACKER_SCHEMA_SQL } from "../lib/db/env"

type SourceRow = Record<string, unknown>

const taskId = process.argv.find((arg) => arg.startsWith("--task="))?.slice("--task=".length).trim()
const dryRun = process.argv.includes("--dry-run")

function numOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.round(parsed) : null
}

function strOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value)
}

async function main(): Promise<void> {
  if (!taskId) {
    console.error("BLOCKED — falta --task=<task-id>")
    process.exitCode = 2
    return
  }

  const source = createClient({ url: "file:data/tracker.db" })
  const sourceTask = await source.execute({
    sql: "select id, title from tasks where id = ?",
    args: [taskId],
  })
  if (sourceTask.rows.length === 0) {
    console.error(`BLOCKED — la tarea ${taskId} no existe en el snapshot`)
    await source.close()
    process.exitCode = 2
    return
  }
  const title = String(sourceTask.rows[0].title)

  const db = getDrizzleDb()
  const targetTask = (await db.execute(sql`
    select id, title
      from ${sql.raw(`${TRACKER_SCHEMA_SQL}."tasks"`)}
     where id = ${taskId}
  `)) as unknown as Array<{ id: string; title: string }>
  if (targetTask.length === 0) {
    console.error(`BLOCKED — la tarea ${taskId} (${title}) no existe en el target`)
    await source.close()
    await closeDrizzle()
    process.exitCode = 2
    return
  }

  const rows = (await source.execute({
    sql: `select task_id, member_id, date, result, timestamp_start, timestamp_end,
                 elapsed_seconds, sort_order, detail_json,
                 offering_att_valor_decision, rival_att_valor_decision, product_id
            from task_sheet_rows
           where task_id = ?
           order by date, member_id, sort_order`,
    args: [taskId],
  })).rows as SourceRow[]

  console.log(`SOURCE — ${title} (${taskId}): ${rows.length} filas en el snapshot`)

  const mapped = rows.map((row) => ({
    taskId: String(row.task_id),
    memberId: String(row.member_id),
    date: String(row.date),
    result: String(row.result),
    timestampStart: strOrNull(row.timestamp_start),
    timestampEnd: strOrNull(row.timestamp_end),
    elapsedSeconds: numOrNull(row.elapsed_seconds),
    sortOrder: Number(row.sort_order),
    detailJson: strOrNull(row.detail_json),
    offeringAttValorDecision: strOrNull(row.offering_att_valor_decision),
    rivalAttValorDecision: strOrNull(row.rival_att_valor_decision),
    productId: strOrNull(row.product_id),
  }))

  const CHUNK = 1000
  let inserted = 0
  if (dryRun) {
    console.log(`DRY RUN — ${mapped.length} filas listas, nada escrito`)
  } else {
    for (let i = 0; i < mapped.length; i += CHUNK) {
      await db.insert(taskSheetRows).values(mapped.slice(i, i + CHUNK)).onConflictDoNothing()
      inserted += Math.min(CHUNK, mapped.length - i)
      console.log(`  ... ${inserted}/${mapped.length}`)
    }
  }

  const targetCount = (await db.execute(sql`
    select count(*)::int as n
      from ${sql.raw(`${TRACKER_SCHEMA_SQL}."task_sheet_rows"`)}
     where task_id = ${taskId}
  `)) as unknown as Array<{ n: number }>

  console.log(
    `COPIED — ${title} (${taskId}): source=${mapped.length} target=${targetCount[0]?.n ?? 0}`,
  )
  if (!dryRun && (targetCount[0]?.n ?? 0) !== mapped.length) {
    console.log("WARN — el target no quedó con la misma cantidad; revisá conflictos/duplicados")
  }

  await source.close()
  await closeDrizzle()
}

main().catch(async (error) => {
  console.error("FAIL —", error instanceof Error ? error.message : error)
  await closeDrizzle().catch(() => undefined)
  process.exitCode = 1
})
