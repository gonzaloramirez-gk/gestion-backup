/**
 * Consolidación de tareas duplicadas con la misma planilla (misma sheet_url)
 * en UNA tarea canónica.
 *
 * Escenario real: quedaron 3 tareas "M6" (creadas por gonza, eli y anto) con
 * la MISMA URL de planilla. El modelo nuevo es 1 tarea general por planilla;
 * este script mueve los datos de las duplicadas a la canónica y borra las
 * vacías.
 *
 * Tablas movidas (task_id → canónica):
 *   - task_sheet_members   (PK task_id, member_id → INSERT OR IGNORE)
 *   - task_daily_stats     (PK task_id, member_id, date, result → conflicto:
 *                           se SUMAN los counts; el resto se inserta)
 *   - task_sheet_rows      (id global → UPDATE task_id)
 *   - task_day_first_rows  (PK task_id, member_id, date → INSERT OR IGNORE)
 *   - task_goals           (id global → UPDATE task_id)
 *
 * Modo seguro: sin --apply NO escribe nada (dry-run con resumen).
 *
 * Uso:
 *   $env:TURSO_DATABASE_URL="libsql://..."
 *   $env:TURSO_AUTH_TOKEN="..."
 *   npx tsx scripts/consolidate-m6.ts                # dry-run
 *   npx tsx scripts/consolidate-m6.ts --apply        # ejecuta
 *   npx tsx scripts/consolidate-m6.ts --task "M6"    # otro título (default "M6")
 *   npx tsx scripts/consolidate-m6.ts --keep <id>    # forzar canónica
 */
import { getDb } from "../lib/db/connection"

type TaskInfo = {
  id: string
  created_by: string
  created_by_username: string | null
  sheet_url: string | null
  rows: number
  stats: number
  members: number
  firstRows: number
  goals: number
}

async function taskInfo(db: Awaited<ReturnType<typeof getDb>>, id: string): Promise<TaskInfo> {
  const [task, rows, stats, members, firstRows, goals] = await Promise.all([
    db.execute("SELECT t.id, t.created_by, u.username AS created_by_username, t.sheet_url FROM tasks t LEFT JOIN users u ON u.id = t.created_by WHERE t.id = ?", [id]),
    db.execute("SELECT COUNT(*) AS n FROM task_sheet_rows WHERE task_id = ?", [id]),
    db.execute("SELECT COUNT(*) AS n FROM task_daily_stats WHERE task_id = ?", [id]),
    db.execute("SELECT COUNT(*) AS n FROM task_sheet_members WHERE task_id = ?", [id]),
    db.execute("SELECT COUNT(*) AS n FROM task_day_first_rows WHERE task_id = ?", [id]),
    db.execute("SELECT COUNT(*) AS n FROM task_goals WHERE task_id = ?", [id]),
  ])
  const t = task.rows[0] as unknown as { id: string; created_by: string; created_by_username: string | null; sheet_url: string | null }
  return {
    id: t.id,
    created_by: t.created_by,
    created_by_username: t.created_by_username,
    sheet_url: t.sheet_url,
    rows: Number((rows.rows[0] as unknown as { n: number }).n),
    stats: Number((stats.rows[0] as unknown as { n: number }).n),
    members: Number((members.rows[0] as unknown as { n: number }).n),
    firstRows: Number((firstRows.rows[0] as unknown as { n: number }).n),
    goals: Number((goals.rows[0] as unknown as { n: number }).n),
  }
}

function line(t: TaskInfo): string {
  const creator = t.created_by_username ?? t.created_by
  return `  - ${t.id}  (creada por ${creator})  rows=${t.rows} stats=${t.stats} members=${t.members} first=${t.firstRows} goals=${t.goals}`
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const apply = args.includes("--apply")
  const titleArg = args.find((a) => a.startsWith("--task="))
  const keepArg = args.find((a) => a.startsWith("--keep="))
  const title = titleArg ? titleArg.split("=")[1] : "M6"
  const keepId = keepArg ? keepArg.split("=")[1] : undefined

  const db = await getDb()

  // 1. Listar candidatas por título (sin distinguir mayúsculas).
  const candidates = await db.execute("SELECT id FROM tasks WHERE LOWER(TRIM(title)) = LOWER(?) ORDER BY created_at ASC", [title])
  const ids = candidates.rows.map((r) => (r as unknown as { id: string }).id)
  if (ids.length === 0) {
    console.error(`No hay tareas con título "${title}".`)
    process.exit(1)
  }
  const infos = await Promise.all(ids.map((id) => taskInfo(db, id)))
  console.log(`Tareas con título "${title}":`)
  for (const t of infos) console.log(line(t))

  // 2. Determinar la canónica.
  let canonicalId: string
  if (keepId) {
    if (!ids.includes(keepId)) {
      console.error(`--keep=${keepId} no está entre las tareas candidatas.`)
      process.exit(1)
    }
    canonicalId = keepId
  } else {
    // La que tenga más datos es la canónica (empate → la más antigua).
    canonicalId = [...infos].sort((a, b) => b.rows - a.rows || b.stats - a.stats || a.id.localeCompare(b.id))[0].id
  }
  const canonical = infos.find((t) => t.id === canonicalId)!
  const duplicates = infos.filter((t) => t.id !== canonicalId)
  console.log(`\nCanónica: ${canonical.id} (${canonical.created_by_username ?? canonical.created_by})`)
  if (duplicates.length === 0) {
    console.log("No hay duplicadas — nada que consolidar.")
    process.exit(0)
  }

  const sameSheet = duplicates.every((d) => d.sheet_url === canonical.sheet_url)
  if (!sameSheet) {
    console.error("\nERROR: las duplicadas NO comparten sheet_url con la canónica.")
    for (const d of duplicates) console.log(`  ${d.id}: ${d.sheet_url}`)
    console.error(`  canónica: ${canonical.sheet_url}`)
    console.error("Abortando: consolidar planillas distintas mezclaría data de orígenes diferentes.")
    process.exit(1)
  }

  console.log("\nDuplicadas a consolidar:")
  for (const d of duplicates) console.log(line(d))

  if (!apply) {
    console.log("\n[dry-run] Nada se escribió. Corré con --apply para ejecutar.")
    process.exit(0)
  }

  // 3. Mover datos.
  const totals = { members: 0, statsNew: 0, statsMerged: 0, rows: 0, firstRows: 0, goals: 0 }
  for (const dup of duplicates) {
    // task_sheet_members: link único por (task, member). Si la canónica ya
    // tiene ese member (misma persona en las dos tareas), se conserva el
    // link existente y se descarta el de la duplicada.
    const members = await db.execute("SELECT member_id FROM task_sheet_members WHERE task_id = ?", [dup.id])
    for (const r of members.rows) {
      const memberId = (r as unknown as { member_id: string }).member_id
      const res = await db.execute("INSERT OR IGNORE INTO task_sheet_members (task_id, member_id, sheet_user) SELECT ?, member_id, sheet_user FROM task_sheet_members WHERE task_id = ? AND member_id = ?", [canonicalId, dup.id, memberId])
      totals.members += Number(res.rowsAffected)
    }
    // Las filas fuente quedaron copiadas → borrar la copia de la duplicada.
    await db.execute("DELETE FROM task_sheet_members WHERE task_id = ?", [dup.id])

    // task_daily_stats: PK (task, member, date, result). Conflicto → se
    // suman los counts y se conservan los agregados no nulos.
    const stats = await db.execute("SELECT member_id, date, result FROM task_daily_stats WHERE task_id = ?", [dup.id])
    for (const r of stats.rows) {
      const { member_id, date, result } = r as unknown as { member_id: string; date: string; result: string }
      const ins = await db.execute(
        `INSERT OR IGNORE INTO task_daily_stats
           (task_id, member_id, date, result, count, avg_elapsed_seconds, min_elapsed_seconds, max_elapsed_seconds, rows_with_elapsed, total_gap_seconds, max_gap_seconds, gap_count, coverage_start, coverage_end)
         SELECT ?, member_id, date, result, count, avg_elapsed_seconds, min_elapsed_seconds, max_elapsed_seconds, rows_with_elapsed, total_gap_seconds, max_gap_seconds, gap_count, coverage_start, coverage_end
         FROM task_daily_stats WHERE task_id = ? AND member_id = ? AND date = ? AND result = ?`,
        [canonicalId, dup.id, member_id, date, result],
      )
      if (Number(ins.rowsAffected) === 1) {
        totals.statsNew += 1
      } else {
        await db.execute(
          `UPDATE task_daily_stats SET
             count = count + (SELECT count FROM task_daily_stats WHERE task_id = ? AND member_id = ? AND date = ? AND result = ?),
             rows_with_elapsed = rows_with_elapsed + (SELECT rows_with_elapsed FROM task_daily_stats WHERE task_id = ? AND member_id = ? AND date = ? AND result = ?),
             total_gap_seconds = total_gap_seconds + (SELECT total_gap_seconds FROM task_daily_stats WHERE task_id = ? AND member_id = ? AND date = ? AND result = ?),
             max_gap_seconds = MAX(max_gap_seconds, (SELECT max_gap_seconds FROM task_daily_stats WHERE task_id = ? AND member_id = ? AND date = ? AND result = ?)),
             gap_count = gap_count + (SELECT gap_count FROM task_daily_stats WHERE task_id = ? AND member_id = ? AND date = ? AND result = ?),
             avg_elapsed_seconds = CASE WHEN (SELECT rows_with_elapsed FROM task_daily_stats WHERE task_id = ? AND member_id = ? AND date = ? AND result = ?) + rows_with_elapsed > 0
                 THEN ((avg_elapsed_seconds * rows_with_elapsed) + ((SELECT avg_elapsed_seconds FROM task_daily_stats WHERE task_id = ? AND member_id = ? AND date = ? AND result = ?) * (SELECT rows_with_elapsed FROM task_daily_stats WHERE task_id = ? AND member_id = ? AND date = ? AND result = ?))) / ((SELECT rows_with_elapsed FROM task_daily_stats WHERE task_id = ? AND member_id = ? AND date = ? AND result = ?) + rows_with_elapsed)
                 ELSE avg_elapsed_seconds END,
             min_elapsed_seconds = MIN(min_elapsed_seconds, (SELECT min_elapsed_seconds FROM task_daily_stats WHERE task_id = ? AND member_id = ? AND date = ? AND result = ?)),
             coverage_start = COALESCE((SELECT coverage_start FROM task_daily_stats WHERE task_id = ? AND member_id = ? AND date = ? AND result = ?), coverage_start),
             coverage_end = COALESCE((SELECT coverage_end FROM task_daily_stats WHERE task_id = ? AND member_id = ? AND date = ? AND result = ?), coverage_end)
           WHERE task_id = ? AND member_id = ? AND date = ? AND result = ?`,
          [dup.id, member_id, date, result,
           dup.id, member_id, date, result,
           dup.id, member_id, date, result,
           dup.id, member_id, date, result,
           dup.id, member_id, date, result,
           dup.id, member_id, date, result,
           dup.id, member_id, date, result,
           dup.id, member_id, date, result,
           dup.id, member_id, date, result,
           dup.id, member_id, date, result,
           dup.id, member_id, date, result,
           dup.id, member_id, date, result,
           dup.id, member_id, date, result,
           dup.id, member_id, date, result,
           dup.id, member_id, date, result,
           canonicalId, member_id, date, result],
        )
        totals.statsMerged += 1
      }
    }
    // Las filas fuente quedaron copiadas o fusionadas → borrarlas.
    await db.execute("DELETE FROM task_daily_stats WHERE task_id = ?", [dup.id])

    // task_sheet_rows: id global → UPDATE directo.
    const rows = await db.execute("UPDATE task_sheet_rows SET task_id = ? WHERE task_id = ?", [canonicalId, dup.id])
    totals.rows += Number(rows.rowsAffected)

    // task_day_first_rows: PK (task, member, date) → INSERT OR IGNORE.
    const first = await db.execute(
      `INSERT OR IGNORE INTO task_day_first_rows (task_id, member_id, date, timestamp_start, timestamp_end, elapsed_seconds, result, updated_at)
       SELECT ?, member_id, date, timestamp_start, timestamp_end, elapsed_seconds, result, updated_at
       FROM task_day_first_rows WHERE task_id = ?`,
      [canonicalId, dup.id],
    )
    totals.firstRows += Number(first.rowsAffected)
    // Las filas fuente quedaron copiadas → borrarlas.
    await db.execute("DELETE FROM task_day_first_rows WHERE task_id = ?", [dup.id])

    // task_goals: id global → UPDATE directo.
    const goals = await db.execute("UPDATE task_goals SET task_id = ? WHERE task_id = ?", [canonicalId, dup.id])
    totals.goals += Number(goals.rowsAffected)

    // 4. Borrar la duplicada (debe quedar sin datos).
    const after = await taskInfo(db, dup.id)
    const remaining = after.rows + after.stats + after.members + after.firstRows + after.goals
    if (remaining !== 0) {
      console.error(`\nERROR: ${dup.id} aún tiene ${remaining} filas tras mover. NO se borra la tarea.`)
      process.exit(1)
    }
    await db.execute("DELETE FROM tasks WHERE id = ?", [dup.id])
    console.log(`  ✓ ${dup.id} consolidada y eliminada`)
  }

  // 5. Resumen final.
  console.log(`\nResumen: members=${totals.members} statsNuevas=${totals.statsNew} statsFusionadas=${totals.statsMerged} rows=${totals.rows} first=${totals.firstRows} goals=${totals.goals}`)
  console.log(`Canónica final:`)
  console.log(line(await taskInfo(db, canonicalId)))
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err)
    process.exit(1)
  },
)
