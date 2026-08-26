/**
 * Server-side core para las ventanas de bache del dashboard PM.
 *
 * Extraído del wrapper `"use server"` para poder testearlo sin contexto de
 * Next (cookies()/revalidatePath) — mismo patrón que reorder-core. El action
 * en `lib/actions/pm-dashboard.ts` solo delega acá.
 */
import { query, queryOne } from "@/lib/db/query"
import { BACHE_MIN_SECONDS } from "@/lib/domain/baches"
import { isISODate } from "@/lib/domain/date"
import { gapBetweenRows, secondsOfDay, type BusyInterval } from "@/lib/services/task-sheets"

export type BacheWindow = {
  /** Jornada (fecha de task_sheet_rows, wall-clock local). */
  date: string
  /** Inicio del bache (HH:00) — fin de la tarea anterior. */
  from: string
  /** Fin del bache (HH:00) — inicio de la tarea siguiente. */
  to: string
  minutes: number
}

export type BacheWindowsResult =
  | {
      ok: true
      data: { windows: BacheWindow[]; totalMinutes: number; thresholdMinutes: number }
    }
  | { ok: false; error: string }

type RowStamp = {
  memberId: string
  date: string
  timestampStart: string
  timestampEnd: string
}

/**
 * Ventanas de bache desde las rows ya cargadas — los MISMOS helpers del
 * sync (gapBetweenRows: fin→inicio, lote, almuerzo con gracia, reuniones)
 * con AGRUPACIÓN POR DÍA: la jornada termina a las 18:00 y el gap entre la
 * última tarea de un día y la primera del siguiente NUNCA es un bache.
 */
export function computeBacheWindows(
  rows: Array<{ start: string; end: string | null }>,
  memberId: string,
  thresholdSeconds: number,
  busy: ReadonlyMap<string, BusyInterval[]> = new Map(),
): BacheWindow[] {
  const stamps: RowStamp[] = rows
    .filter((row) => row.start && row.end)
    .map((row) => ({
      memberId,
      date: row.start.slice(0, 10),
      timestampStart: row.start,
      timestampEnd: row.end as string,
    }))

  const byDate = new Map<string, RowStamp[]>()
  for (const stamp of stamps) {
    const list = byDate.get(stamp.date)
    if (list) list.push(stamp)
    else byDate.set(stamp.date, [stamp])
  }

  const windows: BacheWindow[] = []
  for (const [date, group] of byDate) {
    if (group.length < 2) continue
    group.sort((a, b) =>
      a.timestampStart < b.timestampStart ? -1 : a.timestampStart > b.timestampStart ? 1 : 0,
    )
    const busyOfDay = busy.get(`${memberId}|${date}`)
    for (let i = 1; i < group.length; i++) {
      const prev = group[i - 1]
      const curr = group[i]
      const seconds = gapBetweenRows(prev.timestampEnd, curr.timestampStart, curr.timestampEnd, busyOfDay)
      if (Number.isNaN(seconds) || seconds < thresholdSeconds) continue
      // Fin de la ventana: caso lote (mismo start) el gap real va del finish
      // anterior al finish actual — misma regla que buildGapDetails.
      const to =
        secondsOfDay(curr.timestampStart) > secondsOfDay(prev.timestampEnd)
          ? curr.timestampStart
          : curr.timestampEnd
      windows.push({
        date,
        from: prev.timestampEnd.slice(11, 16),
        to: to.slice(11, 16),
        minutes: Math.round(seconds / 60),
      })
    }
  }
  windows.sort((a, b) => b.date.localeCompare(a.date) || b.from.localeCompare(a.from))
  return windows
}

export async function getBacheWindowsCore(
  taskId: string,
  memberId: string,
  desde: string,
  hasta: string,
): Promise<BacheWindowsResult> {
  if (!taskId || !memberId || !isISODate(desde) || !isISODate(hasta)) {
    return { ok: false, error: "Parámetros inválidos." }
  }

  const task = await queryOne<{ threshold: number }>(
    "SELECT gap_threshold_seconds AS threshold FROM tasks WHERE id = ?",
    [taskId],
  )
  // Piso global de 10 min (regla de negocio) — el umbral por tarea solo
  // aplica cuando es mayor.
  const thresholdSeconds = Math.max(Number(task?.threshold ?? 120), BACHE_MIN_SECONDS)

  // Misma fuente que la card del dashboard: los stats POR JORNADA que persiste
  // el sync (task_daily_stats, result='done'). Las ventanas (from→to, seconds)
  // vienen de gap_windows_json, que el sync escribe junto al total — así la
  // card y el modal leen exactamente los mismos gaps, con sus horarios.
  const rows = await query<{
    date: string
    total_gap_seconds: number
    gap_windows_json: string | null
  }>(
    `SELECT date, total_gap_seconds, gap_windows_json
     FROM task_daily_stats
     WHERE task_id = ? AND member_id = ? AND result = 'done'
       AND total_gap_seconds > 0 AND date >= ? AND date <= ?
     ORDER BY date DESC`,
    [taskId, memberId, desde, hasta],
  )

  const windows: BacheWindow[] = []
  let totalSeconds = 0
  for (const row of rows) {
    totalSeconds += Number(row.total_gap_seconds)
    for (const gap of parseGapWindows(row.gap_windows_json)) {
      windows.push({
        date: row.date,
        from: gap.from.slice(11, 16),
        to: gap.to.slice(11, 16),
        minutes: Math.round(gap.seconds / 60),
      })
    }
  }

  return {
    ok: true,
    data: {
      windows,
      totalMinutes: Math.round(totalSeconds / 60),
      thresholdMinutes: Math.round(thresholdSeconds / 60),
    },
  }
}

/** JSON de ventanas guardado por el sync: [{ from: ISO, to: ISO, seconds }]. */
function parseGapWindows(json: string | null): Array<{ from: string; to: string; seconds: number }> {
  if (!json) return []
  try {
    const parsed = JSON.parse(json) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter(
        (g): g is { from: string; to: string; seconds: number } =>
          typeof g === "object" &&
          g !== null &&
          typeof (g as { from?: unknown }).from === "string" &&
          typeof (g as { to?: unknown }).to === "string" &&
          typeof (g as { seconds?: unknown }).seconds === "number",
      )
      .map((g) => ({ from: g.from, to: g.to, seconds: g.seconds }))
  } catch {
    return []
  }
}
