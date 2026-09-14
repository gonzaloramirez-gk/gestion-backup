/**
 * Backfill STAGING de baches (2026-09-14) — SOLO copia temp, NUNCA prod.
 *
 * Contexto auditoría: 6 filas task_daily_stats con total_gap_seconds>86400
 * (imposibles, >24h) + 482 'done' con gap_windows_json IS NULL (stats viejos
 * congelados). La card PM lee el persistido; el diálogo recomputa en vivo con
 * buildGapDetails — divergen hasta el próximo recompute.
 *
 * Este script:
 *  1. Exige STAGING_DB=file:... bajo C:/Users/Gonza/AppData/Local/Temp/opencode/
 *     y REHUSA correr contra data/tracker.db (prod). Sin STAGING_DB aborta.
 *  2. Lista candidatas (done + gap>86400 OR windows IS NULL) — las fechas que en
 *     prod se pasarían como forceRecomputeDates a syncTaskSheet(taskId,
 *     { forceRecomputeDates: [...] }) vía remediate-dup-rows.ts --recompute-only.
 *  3. Compara PM-vs-diálogo ANTES (stats persistido vs buildGapDetails vivo).
 *  4. Recomputa OFFLINE desde task_sheet_rows acumuladas (misma matemática del
 *     sync: buildGapDetails + busy, sin fetch de Sheets) y UPDATEa solo la copia
 *     staging (total/max/count/windows).
 *  5. Compara PM-vs-diálogo DESPUÉS (deben converger).
 *
 * Uso (SIEMPRE sobre copia temp, NUNCA prod):
 *   Copy-Item data\tracker.db C:\Users\Gonza\AppData\Local\Temp\opencode\tracker-staging-audit.db -Force
 *   $env:STAGING_DB="file:///C:/Users/Gonza/AppData/Local/Temp/opencode/tracker-staging-audit.db"
 *   npx tsx scripts/audit-staging-backfill.ts
 *
 * Backfill REAL en prod (syncTaskSheet con forceRecomputeDates por tarea/fecha):
 *   PENDIENTE EXPLÍCITO — requiere confirmación del maintainer. NO correr sin
 *   aviso. Comando documentado (una fecha, modo recompute-only, sin borrar):
 *   npx tsx scripts/remediate-dup-rows.ts --date=YYYY-MM-DD --recompute-only --yes
 *   Para las 16 fechas con NULL/imposibles, repetir por fecha o extender el
 *   script a lista explícita de fechas (ver docs/architecture.md).
 */
import { BACHE_MIN_SECONDS } from "@/lib/domain/baches";
import { getDb } from "@/lib/db/connection";
import { query, mutate } from "@/lib/db/query";
import { buildBusyIndex, buildGapDetails } from "@/lib/services/task-sheets";
import type { TaskSheetRow } from "@/lib/domain";

const STAGING = (process.env.STAGING_DB ?? "").trim();

function fail(message: string): never {
  console.error(`[staging-backfill] ABORTO: ${message}`);
  process.exit(1);
}

if (!STAGING) {
  fail("STAGING_DB ausente. Copiá prod a temp y exportá STAGING_DB=file:///.../tracker-staging-audit.db");
}
const stagingLower = STAGING.toLowerCase().replace(/\\/g, "/");
if (!stagingLower.includes("/temp/opencode/") && !stagingLower.includes("opencode")) {
  fail(`STAGING_DB debe apuntar a C:/Users/Gonza/AppData/Local/Temp/opencode/ (recibido: ${STAGING})`);
}
if (stagingLower.includes("data/tracker.db") || stagingLower.endsWith("/tracker.db")) {
  // tracker.db solo es válido bajo temp/opencode (copia); el prod vive en <repo>/data/.
  if (!stagingLower.includes("temp/opencode")) fail(`STAGING_DB apunta a posible prod (${STAGING}). Solo temp/opencode.`);
}
// Nunca tocar el singleton prod: TURSO_DATABASE_URL manda sobre data/tracker.db.
process.env.TURSO_DATABASE_URL = STAGING;

type Candidate = { task_id: string; member_id: string; date: string; total_gap_seconds: number; gap_count: number; has_windows: number };

async function main(): Promise<void> {
  await getDb();

  const candidates = await query<Candidate>(
    `SELECT task_id, member_id, date, total_gap_seconds, gap_count,
            CASE WHEN gap_windows_json IS NULL THEN 0 ELSE 1 END AS has_windows
     FROM task_daily_stats
     WHERE result = 'done' AND (total_gap_seconds > 86400 OR gap_windows_json IS NULL)
     ORDER BY date DESC, task_id, member_id`,
  );
  const impossible = candidates.filter((c) => Number(c.total_gap_seconds) > 86400);
  console.log(`[staging-backfill] candidatas done: ${candidates.length} (imposibles >86400: ${impossible.length}, NULL windows: ${candidates.length - candidates.filter((c) => c.has_windows === 1).length})`);
  for (const row of impossible.slice(0, 10)) {
    console.log(`  IMPOSIBLE task=${row.task_id.slice(0, 8)} member=${row.member_id.slice(0, 8)} date=${row.date} total=${row.total_gap_seconds}s count=${row.gap_count}`);
  }
  const byTask = new Map<string, Candidate[]>();
  for (const c of candidates) {
    const list = byTask.get(c.task_id);
    if (list) list.push(c);
    else byTask.set(c.task_id, [c]);
  }
  console.log(`[staging-backfill] tareas afectadas: ${byTask.size}`);
  console.log(`[staging-backfill] comando prod PENDIENTE (requiere confirmación, NO correr):`);
  for (const [taskId, list] of [...byTask.entries()].slice(0, 5)) {
    const dates = [...new Set(list.map((c) => c.date))].sort();
    console.log(`  await syncTaskSheet("${taskId}", { forceRecomputeDates: [${dates.map((d) => `"${d}"`).join(", ")}] })`);
  }
  if (byTask.size > 5) console.log(`  ... +${byTask.size - 5} tareas más (ver lista completa en BD staging)`);

  // ---- Comparación PM-vs-diálogo ANTES + recompute OFFLINE (solo staging) ----
  let beforePm = 0;
  let beforeLive = 0;
  let beforeMismatch = 0;
  let updated = 0;
  for (const [taskId, list] of byTask) {
    const thresholdRow = await query<{ gap_threshold_seconds: number | null }>(
      "SELECT gap_threshold_seconds FROM tasks WHERE id = ?",
      [taskId],
    );
    const threshold = Math.max(Number(thresholdRow[0]?.gap_threshold_seconds ?? 120), BACHE_MIN_SECONDS);
    const dates = [...new Set(list.map((c) => c.date))].sort();
    // Filas acumuladas de esas fechas (no del CSV: la BD staging ya las tiene).
    const placeholders = dates.map(() => "?").join(",");
    const rows = await query<{
      member_id: string;
      date: string;
      timestamp_start: string | null;
      timestamp_end: string | null;
    }>(
      `SELECT member_id, date, timestamp_start, timestamp_end FROM task_sheet_rows
       WHERE task_id = ? AND date IN (${placeholders})`,
      [taskId, ...dates],
    );
    const sheetRows: TaskSheetRow[] = rows.map((r) => ({
      memberId: r.member_id,
      date: r.date,
      timestampStart: r.timestamp_start,
      timestampEnd: r.timestamp_end,
    })) as TaskSheetRow[];
    const busy = sheetRows.length > 0 ? await buildBusyIndex(sheetRows) : new Map();
    const details = buildGapDetails(sheetRows, threshold, busy);
    for (const c of list) {
      const pmTotal = Number(c.total_gap_seconds ?? 0);
      const gaps = details.get(c.member_id)?.get(c.date) ?? [];
      const liveTotal = gaps.reduce((sum, g) => sum + g.seconds, 0);
      beforePm += pmTotal;
      beforeLive += liveTotal;
      if (pmTotal !== liveTotal) beforeMismatch += 1;
      // UPDATE solo staging (gap_windows_json + totales, misma forma del sync).
      const maxGap = gaps.reduce((max, g) => Math.max(max, g.seconds), 0);
      await mutate(
        `UPDATE task_daily_stats
         SET total_gap_seconds = ?, max_gap_seconds = ?, gap_count = ?, gap_windows_json = ?
         WHERE task_id = ? AND member_id = ? AND date = ? AND result = 'done'`,
        [liveTotal, maxGap, gaps.length, JSON.stringify(gaps.map((g) => ({ from: g.from, to: g.to, seconds: g.seconds }))), taskId, c.member_id, c.date],
      );
      updated += 1;
    }
  }
  console.log(`[staging-backfill] ANTES: PM sum=${beforePm}s live sum=${beforeLive}s diff=${beforePm - beforeLive}s mismatches=${beforeMismatch}/${candidates.length} (sobre copia staging)`);
  console.log(`[staging-backfill] UPDATEs staging: ${updated} jornadas 'done' recalculadas OFFLINE (sin fetch Sheets).`);

  // ---- Comparación DESPUÉS (re-lee stats staging) ----
  const afterRows = await query<{ total_gap_seconds: number }>(
    `SELECT total_gap_seconds FROM task_daily_stats
     WHERE result = 'done' AND (total_gap_seconds > 86400 OR gap_windows_json IS NULL)`,
  );
  // Tras el recompute, las imposibles/NULL deben tender a 0 (quedan solo las que
  // el vivo también ve como bache, pero ya con ventanas persistidas).
  console.log(`[staging-backfill] DESPUÉS: candidatas restantes (gap>86400 OR windows NULL): ${afterRows.length} (esperado 0 si todo convergió)`);
  const remainingImpossible = await query<{ n: number }>(
    "SELECT COUNT(*) AS n FROM task_daily_stats WHERE result = 'done' AND total_gap_seconds > 86400",
  );
  console.log(`[staging-backfill] DESPUÉS imposibles >86400: ${Number(remainingImpossible[0]?.n ?? 0)} (esperado 0)`);
  console.log("[staging-backfill] listo en STAGING. Prod intacto (data/tracker.db nunca escrito en esta tarea).");
}

main().catch((error) => {
  console.error("[staging-backfill] fatal:", error);
  process.exit(1);
});
