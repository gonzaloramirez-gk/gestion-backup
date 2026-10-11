/**
 * Sheet → range-report adapter (paridad planilla/plataforma, rework-baches
 * 2026-09-24).
 *
 * PURE (no DB, no node:fs): folds pre-extracted sheet inputs into the SAME
 * `SupervisorRangeReport` shape the platform views consume, with the SAME
 * shared math (`summarizeBacheTotals`, `rankMembers`,
 * `buildUnifiedDayTimeline`, `formatBacheMinutes` at render). The server
 * (`lib/services/sheet-range-report.ts`) assembles the inputs from
 * `getTaskSheetView` (same fetch as the detail, no parallel fetch) plus the
 * range justifications/holidays.
 *
 * Numbers: tareas/promedio come from the sheet stats/elapsed maps; bache is
 * the canonical gross (>= 10 min, uncovered, uncapped); excess is the
 * canonical per-period buckets (capped 1 h); the day total is the canonical
 * net (bache pending + excess pending, clamp >= 0) — identical semantics to
 * `buildDailyReport` for platform, keyed by memberId instead of personId
 * (sheets have no RPC identity; `personId` stays null and the drill-down is
 * disabled by the caller).
 */

import { sheetDayReconcileFromTotals, summarizeBacheTotals } from "@/lib/domain/bache-summary"
import {
  clampedExcessJustificationSeconds,
  clampedJustificationSeconds,
  type ExcessBucket,
  type MeetingWindowMs,
} from "@/lib/domain/baches"
import { eachDateInRange } from "@/lib/domain/date"
import { normalizeGapHM, justifiedGapViewKey } from "@/lib/domain/gap-justification-keys"
import {
  buildInitiativeHourlyTasks,
  type HourlyMemberInput,
} from "@/lib/domain/initiative-hourly-tasks"
import {
  buildUnifiedDayTimeline,
  msToArtDaySeconds,
  parseSheetTimestampMs,
  rankMembers,
  type DayTimeline,
  type ExternalWorkInterval,
  type MemberDayStats,
} from "@/lib/domain/seguimiento"
import type { TaskGapDetail, TaskWindow } from "@/lib/domain/sheet"
import type {
  SupervisorDailyReport,
  SupervisorMemberReportStats,
  SupervisorRangeReport,
} from "@/lib/services/seguimiento"

export type SheetReportMember = {
  memberId: string
  memberName: string
  /** users.celula del dueño del miembro (para el gráfico por franja). */
  celula?: string | null
  /** people.picture (Google photo) — null when never linked via OAuth. */
  picture?: string | null
}

/**
 * Pre-extracted inputs (the server assembles them; this module only folds).
 * All maps are keyed by memberId → YYYY-MM-DD unless noted.
 */
export type SheetReportSource = {
  taskId: string
  taskTitle: string
  /**
   * M de la tarea (`tasks.max_gap_tolerance_seconds`, modelo
   * baches-overtime-in-tarea 2026-09-30): la timeline unificada aporta
   * `work = min(net, M)` y emite el remanente `net − M` como gap. Ausente →
   * default 180 (M6); el service siempre lo setea desde la tarea.
   */
  maxToleranceSeconds?: number | null
  members: SheetReportMember[]
  /** Done counts from the sheet stats matrix. */
  doneByMemberDate: ReadonlyMap<string, ReadonlyMap<string, number>>
  /** Elapsed averages ({avgSeconds, rows}) from the elapsed map. */
  elapsedByMemberDate: ReadonlyMap<string, ReadonlyMap<string, { avgSeconds: number; rows: number }>>
  /** Latest row end stamp per (member, date) for "Última entrega". */
  ultimaByMemberDate: ReadonlyMap<string, ReadonlyMap<string, string>>
  /** Work windows per (member, date) for the unified timelines. */
  windowsByMemberDate: ReadonlyMap<string, ReadonlyMap<string, TaskWindow[]>>
  /**
   * Reuniones de Calendar por `memberId|YYYY-MM-DD` (ms UTC): la timeline
   * unificada las resta (paridad con el modal y las stats de planilla).
   * Ausente = sin reuniones (comportamiento histórico).
   */
  busyByMemberDate?: ReadonlyMap<string, readonly MeetingWindowMs[]>
  /**
   * Trabajo de la persona en OTRAS iniciativas (cobertura cross-task) por
   * `memberId|YYYY-MM-DD`: la timeline unificada marca los huecos cubiertos
   * (`coveredByInitiative`, paridad con el modal). Ausente = sin cobertura.
   */
  coverageByMemberDate?: ReadonlyMap<string, ReadonlyArray<ExternalWorkInterval>>
  /** Uncovered bache windows (>= 10 min, UNCAPPED) per (member, date). */
  bachesByMemberDate: ReadonlyMap<string, ReadonlyMap<string, TaskGapDetail[]>>
  /** Canonical excess buckets (capped) per (member, date). */
  excessByMemberDate: ReadonlyMap<string, ReadonlyMap<string, ExcessBucket[]>>
  /** Stacked justified minutes by `justifiedGapViewKey` (window anchors). */
  windowJustified: ReadonlyMap<string, number>
  /** Stacked justified minutes by `memberId|taskId|date|period` (excess). */
  excessJustified: ReadonlyMap<string, number>
  /**
   * Conteos canónicos de pausas por (miembro, fecha) — del `pauseTotals` de
   * `getTaskSheetView` (mismo `countCountedPauses` con la extracción canónica):
   * viajan al header de la timeline para que muestre los MISMOS conteos que las
   * filas/stats (Opción A, parte 2).
   */
  pauseCountsByMemberDate?: ReadonlyMap<
    string,
    ReadonlyMap<string, { count: number; excessCount: number; bacheCount: number }>
  >
  /**
   * Conteos de macheo por (miembro, fecha) desde `task_daily_stats`
   * (hard_match / soft_match / not_found). El server los deriva de la matriz
   * `stats` YA cargada de `getTaskSheetView` (0 queries nuevas); ausente =
   * sin datos de macheo (la UI oculta la línea).
   */
  matchByMemberDate?: ReadonlyMap<string, ReadonlyMap<string, { hardMatch: number; softMatch: number; notFound: number }>>
  /** Holidays by date (YYYY-MM-DD → name). */
  holidays: ReadonlyMap<string, string>
  desde: string
  hasta: string
}

/**
 * Combines canonical day stats of ONE member across the range: tasks/baches/
 * excess/justified sum, promedio weighted by tasks, ultima = MAX — the same
 * formula as `combineDayStats` in the platform report (kept local so this
 * module stays dependency-free of the service implementation).
 */
function combineSheetDayStats(days: MemberDayStats[]): MemberDayStats {
  const tareas = days.reduce((acc, d) => acc + d.tareas, 0)
  const workSeconds = days.reduce((acc, d) => acc + (d.promedio ?? 0) * d.tareas, 0)
  const combined: MemberDayStats = {
    tareas,
    promedio: tareas === 0 ? null : workSeconds / tareas,
    baches: days.reduce((acc, d) => acc + d.baches, 0),
    reintentos: days.reduce((acc, d) => acc + (d.reintentos ?? 0), 0),
    ultima: days.reduce<string | null>((acc, d) => {
      if (!d.ultima) return acc
      if (!acc) return d.ultima
      return new Date(d.ultima).getTime() > new Date(acc).getTime() ? d.ultima : acc
    }, null),
  }
  if (days.some((d) => d.dayTotalSeconds !== undefined)) {
    combined.excessSeconds = days.reduce((acc, d) => acc + (d.excessSeconds ?? 0), 0)
    combined.justifiedSeconds = days.reduce((acc, d) => acc + (d.justifiedSeconds ?? 0), 0)
    combined.justifiedExcessSeconds = days.reduce((acc, d) => acc + (d.justifiedExcessSeconds ?? 0), 0)
    combined.dayTotalSeconds = days.reduce((acc, d) => acc + (d.dayTotalSeconds ?? 0), 0)
    combined.bacheCount = days.reduce((acc, d) => acc + (d.bacheCount ?? 0), 0)
    combined.justifiedCount = days.reduce((acc, d) => acc + (d.justifiedCount ?? 0), 0)
    combined.partialCount = days.reduce((acc, d) => acc + (d.partialCount ?? 0), 0)
    combined.netCount = days.reduce((acc, d) => acc + (d.netCount ?? 0), 0)
  }
  // Conteos de macheo (planilla): se suman solo si algún día los trae; si no,
  // la clave queda ausente (mismo objeto que antes para plataforma/legacy).
  if (days.some((d) => d.hardMatch !== undefined || d.softMatch !== undefined || d.notFound !== undefined)) {
    combined.hardMatch = days.reduce((acc, d) => acc + (d.hardMatch ?? 0), 0)
    combined.softMatch = days.reduce((acc, d) => acc + (d.softMatch ?? 0), 0)
    combined.notFound = days.reduce((acc, d) => acc + (d.notFound ?? 0), 0)
  }
  return combined
}

function memberInfo(member: SheetReportMember): Pick<SupervisorMemberReportStats, "memberId" | "personId" | "displayName" | "email" | "picture"> {
  return { memberId: member.memberId, personId: null, displayName: member.memberName, email: null, picture: member.picture ?? null }
}

/**
 * Builds the sheet range report: ONE daily section per day with movement
 * (same policy as the platform range report: days without done tasks are not
 * listed, members rank with >= 1 task, the rest count as zero).
 */
export function buildSheetRangeReport(src: SheetReportSource): SupervisorRangeReport {
  const days: SupervisorDailyReport[] = []
  const canonicalByMember = new Map<string, MemberDayStats[]>()

  for (const date of eachDateInRange(src.desde, src.hasta)) {
    const entries: Array<{ key: string; stats: SupervisorMemberReportStats }> = []
    const timelines: Record<string, DayTimeline | null> = {}
    let movement = false

    for (const member of src.members) {
      const tareas = src.doneByMemberDate.get(member.memberId)?.get(date) ?? 0
      if (tareas <= 0) continue
      movement = true

      // Timeline from the member's own work windows (unified builder, same
      // canonical waterfill + lunch/break split as platform). Members whose
      // rows carry no timestamps have done tasks but no windows: they rank
      // (their tasks count) with a null timeline, same as a platform member
      // without valid intervals.
      const windows = src.windowsByMemberDate.get(member.memberId)?.get(date) ?? []
      // Reuniones del día (paridad con el modal/stats de planilla): el hueco
      // cubierto por una reunión de Calendar deja de ser bache también acá.
      const busy = src.busyByMemberDate?.get(`${member.memberId}|${date}`) ?? []
      // Cobertura cross-task del día (paridad con el modal): el hueco que pisa
      // trabajo en otra iniciativa viaja `coveredByInitiative`, no bache.
      const externalWork = src.coverageByMemberDate?.get(`${member.memberId}|${date}`) ?? []
      const timeline =
        windows.length > 0
          ? buildUnifiedDayTimeline(
              {
                sheetTasks: [{ taskId: src.taskId, taskTitle: src.taskTitle, windows, maxToleranceSeconds: src.maxToleranceSeconds }],
              },
              // Paridad plataforma (fix R5): las ventanas justificadas del día
              // viajan a la timeline unificada para que el bache se pinte AZUL
              // y el header lo netee (antes el sheet-agregado perdía ambos: la
              // justificación existía en `stats` pero no en los gaps).
              {
                date,
                justifiedKeys: new Set(src.windowJustified.keys()),
                ...(busy.length > 0 ? { busy } : null),
                ...(externalWork.length > 0 ? { externalWork } : null),
              },
            )
          : null

      // Canonical totals (same layer as platform `buildDailyReport`): gross
      // bache windows minutes-aware netted + capped excess buckets with
      // per-period justification clamp.
      const bacheList = src.bachesByMemberDate.get(member.memberId)?.get(date) ?? []
      const buckets = src.excessByMemberDate.get(member.memberId)?.get(date) ?? []
      const bacheWindows = bacheList.map((window) => {
        const stacked = src.windowJustified.get(justifiedGapViewKey(date, window.from, window.to)) ?? 0
        const justifiedSeconds =
          stacked > 0
            ? Math.min(
                window.seconds,
                clampedJustificationSeconds(stacked, normalizeGapHM(window.from), normalizeGapHM(window.to)),
              )
            : 0
        return { seconds: window.seconds, justified: justifiedSeconds > 0, justifiedSeconds }
      })
      const justifiedExcessSeconds = buckets.reduce((sum, bucket) => {
        const stacked =
          src.excessJustified.get(`${member.memberId}|${src.taskId}|${date}|${bucket.period}`) ?? 0
        return sum + clampedExcessJustificationSeconds(stacked, bucket.excessSeconds)
      }, 0)
      const totals = summarizeBacheTotals({
        baches: bacheWindows,
        excessByPeriod: buckets.map((bucket) => ({ seconds: bucket.excessSeconds })),
        justifiedExcessSeconds,
      })

      const elapsed = src.elapsedByMemberDate.get(member.memberId)?.get(date)
      const match = src.matchByMemberDate?.get(member.memberId)?.get(date)
      const pauseCounts = src.pauseCountsByMemberDate?.get(member.memberId)?.get(date)
      const stats: SupervisorMemberReportStats = {
        tareas,
        promedio: elapsed ? elapsed.avgSeconds : null,
        baches: totals.bacheSeconds,
        reintentos: 0,
        ultima: src.ultimaByMemberDate.get(member.memberId)?.get(date) ?? null,
        ...memberInfo(member),
        excessSeconds: totals.excessSeconds,
        justifiedSeconds: totals.justifiedSeconds,
        justifiedExcessSeconds: totals.justifiedExcessSeconds,
        dayTotalSeconds: totals.netSeconds,
        bacheCount: totals.bacheCount,
        justifiedCount: totals.justifiedCount,
        partialCount: totals.partialCount,
        netCount: totals.netCount,
        // Reconcile canónico del diálogo (Opción A 2026-10-09): MISMA cuenta
        // que las filas/stats/overview; viaja listo para render (0 JS).
        reconcile: sheetDayReconcileFromTotals(totals),
        // Conteos canónicos de pausas (header de la timeline, parte 2).
        ...(pauseCounts ? { pauseCounts } : null),
        // Conteos de macheo (planilla, 0 queries: viajan en `matchByMemberDate`);
        // ausentes = sin datos (plataforma/legacy: la UI oculta la línea).
        ...(match
          ? { hardMatch: match.hardMatch, softMatch: match.softMatch, notFound: match.notFound }
          : null),
      }
      timelines[member.memberId] = timeline
      entries.push({ key: member.memberId, stats })
      const canonical = canonicalByMember.get(member.memberId) ?? []
      canonical.push({
        tareas: stats.tareas,
        promedio: stats.promedio,
        baches: stats.baches,
        reintentos: stats.reintentos,
        ultima: stats.ultima,
        excessSeconds: stats.excessSeconds,
        justifiedSeconds: stats.justifiedSeconds,
        justifiedExcessSeconds: stats.justifiedExcessSeconds,
        dayTotalSeconds: stats.dayTotalSeconds,
        bacheCount: stats.bacheCount,
        justifiedCount: stats.justifiedCount,
        partialCount: stats.partialCount,
        netCount: stats.netCount,
        ...(stats.hardMatch !== undefined || stats.softMatch !== undefined || stats.notFound !== undefined
          ? { hardMatch: stats.hardMatch, softMatch: stats.softMatch, notFound: stats.notFound }
          : null),
      })
      canonicalByMember.set(member.memberId, canonical)
    }

    if (!movement) continue
    days.push({
      artDate: date,
      schemaId: src.taskId,
      ranked: rankMembers(entries).filter((r) => r.stats.tareas >= 1),
      zeroCount: src.members.length - entries.length,
      unlinked: [],
      manualLinks: [],
      holiday: src.holidays.has(date) ? { date, name: src.holidays.get(date) as string } : null,
      timelines,
    })
  }

  const rangeEntries = src.members.map((member) => ({
    key: member.memberId,
    stats: {
      ...combineSheetDayStats(canonicalByMember.get(member.memberId) ?? []),
      ...memberInfo(member),
    } satisfies SupervisorMemberReportStats,
  }))

  const holidaysInRange = [...src.holidays.entries()]
    .filter(([date]) => date >= src.desde && date <= src.hasta)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, name]) => ({ date, name }))

  // Gráfico por franja horaria (0 queries nuevas): las ventanas de trabajo YA
  // cargadas (cada ventana = 1 unidad de trabajo, contada en la franja de su
  // INICIO) y los miembros del detalle (con su célula).
  const hourlyMembers: HourlyMemberInput[] = src.members.map((member) => {
    const tasks: Array<{ date: string; atSec: number }> = []
    const byDate = src.windowsByMemberDate.get(member.memberId)
    if (byDate) {
      for (const [date, windows] of byDate) {
        for (const window of windows) {
          const startMs = parseSheetTimestampMs(window.start)
          if (startMs === null) continue
          tasks.push({ date, atSec: msToArtDaySeconds(startMs) })
        }
      }
    }
    return {
      memberId: member.memberId,
      displayName: member.memberName,
      celula: member.celula ?? null,
      tasks,
    }
  })
  const hourlyTasks = buildInitiativeHourlyTasks(hourlyMembers, eachDateInRange(src.desde, src.hasta))

  return {
    desde: src.desde,
    hasta: src.hasta,
    schemaId: src.taskId,
    ranked: rankMembers(rangeEntries).filter((r) => r.stats.tareas >= 1),
    zeroCount: rangeEntries.filter((e) => e.stats.tareas === 0).length,
    unlinked: [],
    manualLinks: [],
    days,
    holidays: holidaysInRange,
    hourlyTasks,
  }
}
