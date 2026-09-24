/**
 * Sheet aggregated report assembly (paridad planilla/plataforma, rework-baches
 * 2026-09-24) — server-only.
 *
 * `getSheetRangeReport` turns ONE `getTaskSheetView` result (same fetch as the
 * sheet detail, plus the range justifications/holidays) into a
 * `SupervisorRangeReport` via the pure `buildSheetRangeReport` fold — so the
 * sheet view mounts the SAME `SeguimientoRangeReport` component as platform
 * with the SAME shared math, and no parallel fetch breaks the streaming
 * (everything resolves inside the sheet `<Suspense>` section).
 *
 * Returns null without scoped rows (`reportRows` only exists on the scoped
 * branch, i.e. ranges <= 7 days): large ranges stay detail-only.
 */

import { getActiveExcessForRange, getActiveForRange } from "@/lib/db/repos/gap-justifications"
import { buildJustifiedMinutesMap, type JustifiedGapRef } from "@/lib/domain/gap-justification-keys"
import { buildSheetRangeReport, type SheetReportSource } from "@/lib/domain/sheet-range-report"
import { getHolidaysByRange } from "@/lib/db/repos/holidays"
import type { SupervisorRangeReport } from "@/lib/services/seguimiento"
import { buildTaskWindows, type TaskSheetView } from "@/lib/services/task-sheets"

export async function getSheetRangeReport(args: {
  detail: TaskSheetView
  desde: string
  hasta: string
}): Promise<SupervisorRangeReport | null> {
  const { detail, desde, hasta } = args
  const rows = detail.reportRows
  if (!rows || !detail.task.sheetUrl) return null
  const visibleIds = new Set(detail.members.map((member) => member.memberId))

  const [windowRows, excessRows, holidays] = await Promise.all([
    getActiveForRange(desde, hasta),
    getActiveExcessForRange(desde, hasta),
    getHolidaysByRange(desde, hasta),
  ])

  const windowRefs: JustifiedGapRef[] = []
  for (const row of windowRows) {
    if (row.anchorKind !== "window" || row.taskId !== detail.task.id || !visibleIds.has(row.memberId)) continue
    windowRefs.push({ date: row.gapDate, from: row.windowFrom, to: row.windowTo, minutes: row.minutes })
  }
  const windowJustified = buildJustifiedMinutesMap(windowRefs)

  const excessJustified = new Map<string, number>()
  for (const row of excessRows) {
    if (row.anchorKind !== "excess" || row.taskId !== detail.task.id) continue
    if (!row.memberId || !visibleIds.has(row.memberId)) continue
    if (!row.excessDate || !row.excessPeriod || row.excessDate < desde || row.excessDate > hasta) continue
    const key = `${row.memberId}|${row.taskId}|${row.excessDate}|${row.excessPeriod}`
    excessJustified.set(key, (excessJustified.get(key) ?? 0) + Math.max(0, Math.round(row.minutes)))
  }

  const doneByMemberDate = new Map<string, Map<string, number>>()
  for (const [memberId, byDate] of detail.stats) {
    for (const [date, day] of byDate) {
      const done = day.done ?? 0
      if (done <= 0) continue
      let byDateOut = doneByMemberDate.get(memberId)
      if (!byDateOut) {
        byDateOut = new Map()
        doneByMemberDate.set(memberId, byDateOut)
      }
      byDateOut.set(date, done)
    }
  }

  const elapsedByMemberDate = new Map<string, Map<string, { avgSeconds: number; rows: number }>>()
  for (const [memberId, byDate] of detail.elapsed) {
    for (const [date, day] of byDate) {
      if (!(day.rowsWithElapsed > 0)) continue
      let byDateOut = elapsedByMemberDate.get(memberId)
      if (!byDateOut) {
        byDateOut = new Map()
        elapsedByMemberDate.set(memberId, byDateOut)
      }
      byDateOut.set(date, { avgSeconds: day.avgElapsedSeconds, rows: day.rowsWithElapsed })
    }
  }

  const ultimaByMemberDate = new Map<string, Map<string, string>>()
  for (const row of rows) {
    if (!row.timestampEnd || !visibleIds.has(row.memberId)) continue
    let byDate = ultimaByMemberDate.get(row.memberId)
    if (!byDate) {
      byDate = new Map()
      ultimaByMemberDate.set(row.memberId, byDate)
    }
    const current = byDate.get(row.date)
    if (!current || row.timestampEnd > current) byDate.set(row.date, row.timestampEnd)
  }

  const source: SheetReportSource = {
    taskId: detail.task.id,
    taskTitle: detail.task.title,
    members: detail.members.map((member) => ({ memberId: member.memberId, memberName: member.memberName, picture: member.picture ?? null })),
    doneByMemberDate,
    elapsedByMemberDate,
    ultimaByMemberDate,
    windowsByMemberDate: buildTaskWindows(rows),
    bachesByMemberDate: detail.bacheWindows ?? new Map(),
    excessByMemberDate: detail.excessBuckets ?? new Map(),
    windowJustified,
    excessJustified,
    holidays: new Map(holidays.map((h) => [h.date, h.name])),
    desde,
    hasta,
  }
  return buildSheetRangeReport(source)
}
