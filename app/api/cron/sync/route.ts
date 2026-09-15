import { syncAllTaskSheets } from "@/lib/services/task-sheets"
import { isWorkTime } from "@/lib/domain/date"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * Sync endpoint — ya NO lo llama Vercel Cron ni GitHub Actions: el worker de
 * la VPS (scripts/sync-worker.ts) corre el pipeline directo contra Turso.
 * Esta ruta queda como invocación manual/fallback (curl con CRON_SECRET).
 * Protected by CRON_SECRET in production.
 *
 * Work-hour gate: the client only updates the Google sheet during Argentine
 * work hours (Mon–Fri 09:00–18:00, America/Argentina/Buenos_Aires), so the
 * cron must not hit the sheet outside that window. Skipped runs answer 200
 * with { skipped: true } — no error, no sheet request.
 *
 * Manual syncs (the "Sincronizar ahora" button, create/update task) bypass
 * this gate on purpose: the supervisor may need fresh data any time.
 *
 * Pull desactivable por tarea (push-only M6): syncAllTaskSheets saltea las
 * tareas de SHEET_PULL_DISABLED_IDS / SHEET_PULL_DISABLED_TITLES (vía
 * isSheetPullDisabled, fuente única en lib/services/task-sheets) con
 * ok:true + skipped:true — cuentan como skipped, no failed.
 */
export async function GET(request: Request): Promise<Response> {
  const expected = process.env.CRON_SECRET
  const provided = request.headers.get("x-cron-secret") ?? request.headers.get("authorization")?.replace(/^Bearer\s+/i, "")
  const allowed = expected ? provided === expected : process.env.NODE_ENV !== "production"
  if (!allowed) {
    return Response.json({ error: "Unauthorized" }, { status: 401 })
  }

  if (!isWorkTime(new Date())) {
    return Response.json({ ok: true, skipped: true, reason: "outside-work-hours" })
  }

  const results = await syncAllTaskSheets()
  const failed = results.filter((result) => !result.ok)
  const skipped = results.filter((result) => result.skipped)
  return Response.json({ ok: true, synced: results.length, failed: failed.length, skipped: skipped.length, results })
}
