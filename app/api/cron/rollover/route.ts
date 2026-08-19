import { rolloverDailyGoals } from "@/lib/services/task-sheets"
import { isWorkDay } from "@/lib/domain/date"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * Rollover endpoint — ya NO lo llama Vercel Cron: el worker de la VPS
 * (scripts/sync-worker.ts) corre rolloverDailyGoals directo contra Turso.
 * Esta ruta queda como invocación manual/fallback (curl con CRON_SECRET).
 * Archiva los objetivos daily vencidos con snapshot de período y crea el
 * reemplazo del día con fechas fijas = hoy, "limpio" hasta el primer sync
 * de las 9am. Protected by CRON_SECRET.
 *
 * Weekend skip: la hoja solo se actualiza en días hábiles (L-V), así que en
 * sábado/domingo no se crean objetivos que nunca tendrían data (quedarían
 * midiendo 0). Constante ajustable: WORK_WEEKEND_DAYS en lib/domain/date.ts.
 */
export async function GET(request: Request): Promise<Response> {
  const expected = process.env.CRON_SECRET
  const provided = request.headers.get("x-cron-secret") ?? request.headers.get("authorization")?.replace(/^Bearer\s+/i, "")
  const allowed = expected ? provided === expected : process.env.NODE_ENV !== "production"
  if (!allowed) {
    return Response.json({ error: "Unauthorized" }, { status: 401 })
  }

  if (!isWorkDay(new Date())) {
    return Response.json({ ok: true, skipped: true, reason: "weekend" })
  }

  const { archived, created } = await rolloverDailyGoals()
  return Response.json({ ok: true, archived, created })
}
