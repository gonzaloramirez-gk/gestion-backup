/**
 * Detección de justificaciones stale over-net (2026-09-14, updated
 * 2026-09-21) — SOLO LECTURA.
 *
 * Contexto: filas gap_justifications con minutes WALL (ej: Juana M6 2026-09-14
 * 11:02→11:44 = 41' wall vs 29' netos tras el break 11:00–11:15) restaban de
 * más en la card (41+20 vs 29+32 del detalle). El dashboard ya clampeea en
 * lectura y el create-time clampeea en escritura; las filas viejas NO se
 * tocan en prod en esta tarea (código + validación solamente).
 *
 * Este script LISTA las candidatas a backfill para que el maintainer las
 * revise y, si quiere, las corrija a mano o con un UPDATE explícito. NO
 * escribe nada (sin mutate/UPDATE/DELETE).
 *
 * Detección (spec baches-partial-justify 2026-09-21): flag SOLO sobre-neto —
 * fila con stored > net de SU ventana (raw − lunch 12:55–14:05 −
 * breaks 11:00–11:15/16:00–16:15, misma matemática que el dashboard, sin
 * meetings) o clave apilada con SUM > net. Los parciales legítimos
 * (stored ≤ net y suma ≤ net) NUNCA flaggean. Falso positivo posible si la
 * ventana pisaba una reunión (el neto real sería aún menor); el listado
 * muestra stored/net/stacked para decidir.
 *
 * Uso (SIEMPRE sobre copia temp, NUNCA sobre data/tracker.db prod):
 *   cp data/tracker.db C:\Users\Gonza\AppData\Local\Temp\opencode\tracker-copy.db
 *   $env:TURSO_DATABASE_URL="file:///C:/Users/Gonza/AppData/Local/Temp/opencode/tracker-copy.db"
 *   npx tsx scripts/detect-stale-justifications.ts
 */
import { getDb } from "@/lib/db/connection"
import { query } from "@/lib/db/query"
import {
  findStaleJustifications,
  type StaleJustificationRow,
} from "@/lib/domain/stale-justifications"

async function main(): Promise<void> {
  await getDb()
  const rows = await query<StaleJustificationRow>(
    `SELECT id, task_id, member_id, person_id, gap_date, window_from, window_to, minutes, status
     FROM gap_justifications WHERE status = 'active'
     ORDER BY gap_date DESC, window_from ASC`,
  )
  const findings = findStaleJustifications(rows)
  const byId = new Map(findings.map((finding) => [finding.row.id, finding]))
  for (const row of rows) {
    const finding = byId.get(row.id)
    if (!finding) continue
    // Ejemplo canónico: Juana 41 → 29.
    console.log(
      `${row.id} ${row.task_id} ${row.member_id || row.person_id} ${row.gap_date} ${row.window_from}→${row.window_to} stored=${row.minutes}' net=${finding.netMinutes}' stacked=${finding.stackedMinutes}' (${finding.reason})`,
    )
  }
  console.log(`Activas: ${rows.length}, stale over-net: ${findings.length}. Sin escrituras (solo lectura).`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
