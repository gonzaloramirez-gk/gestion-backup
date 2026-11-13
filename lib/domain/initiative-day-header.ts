/**
 * Encabezado de iniciativa en /seguimiento — promedio DEL DÍA EN VISTA, no
 * histórico (decisión de usuario 2026-09, reemplaza las KPI cards por célula y
 * la sección histórica `BachesInitiativeMetrics` en /seguimiento).
 *
 * Puro y client-safe (sin BD ni node:fs): plataforma deriva los 4 números de
 * lo YA cargado para el reporte (`headersFromDeliveries` sobre entregas
 * scoped por iniciativa, SIN filtro de célula — 0 agregación histórica, 0
 * queries nuevas); planilla los pliega con la misma capa canónica desde una
 * vista global acotada SIN célula (`getSheetGlobalDayHeaders`, UNA query
 * extra solo para el header) y la vista los pinta con el MISMO componente
 * para planilla y plataforma, supervisor y PM (paridad por construcción).
 *
 * Los 4 números del día (TODOS los usuarios del día en la iniciativa, sin
 * filtro de célula):
 * - Total tareas del día en la iniciativa.
 * - Tareas promedio por usuario = total / usuarios activos del día.
 * - Tiempo promedio de 1 tarea por usuario (media ponderada por tareas).
 * - Bache promedio por usuario (media de baches por usuario).
 *
 * Tramos (2026-09-25, pedido del dueño): además del promedio del DÍA (que NO
 * cambia), el encabezado calcula dos tramos — Mañana 09:15–13:00 y Tarde
 * 14:00–17:00 ART — con los MISMOS 4 números + usuarios y las MISMAS
 * convenciones del día. Los tramos son EXACTAMENTE los períodos de exceso
 * existentes (`excessPeriodOfSecondsOfDay` de `@/lib/domain/baches`); una
 * tarea (y un bache) pertenece al tramo donde cae su INICIO, y lo que
 * arranca fuera de los dos períodos no entra a ningún tramo (solo al Día).
 *
 * Formato (decisión vigente): tiempos de bache con `formatBacheMinutes`
 * (round canónico) en la vista; tiempos de tarea con `formatDuration`
 * (floor de trabajo) en la vista. Este módulo NO formatea — solo calcula.
 */

import { BACHE_MIN_SECONDS, excessPeriodOfSecondsOfDay } from "@/lib/domain/baches"
import {
  aggregateMemberDeliveries,
  msToArtDaySeconds,
  normalizeDeliveryUsername,
  toInterval,
  type DayTimeline,
  type DeliveryLike,
} from "@/lib/domain/seguimiento"

/** Mínimo que el encabezado necesita de cada usuario activo del día. */
export type InitiativeDayUserStat = Pick<
  { tareas: number; promedio: number | null; baches: number },
  "tareas" | "promedio" | "baches"
>

/** Tramo del día (mañana/tarde) para el toggle del encabezado. */
export type InitiativePeriodKey = "manana" | "tarde"

/** Ambos tramos en su orden canónico (mañana → tarde). */
export const INITIATIVE_PERIOD_KEYS = ["manana", "tarde"] as const

/** Los 4 números + usuarios de UN tramo (mismas convenciones que el día). */
export type InitiativePeriodHeader = {
  /** Suma de tareas del tramo (todos los usuarios). */
  totalTareas: number
  /** Usuarios con ≥ 1 tarea en el tramo. */
  usuarios: number
  /** totalTareas / usuarios (0 sin usuarios, sin dividir por cero). */
  avgTareasPorUsuario: number
  /** Media ponderada por tareas (null sin tareas). */
  avgTareaSeconds: number | null
  /** Media de baches por usuario (0 sin usuarios). */
  avgBacheSeconds: number
}

/** Tramos calculados de un día — solo los que tienen datos (≥ 1 usuario). */
export type InitiativeDayPeriods = Partial<Record<InitiativePeriodKey, InitiativePeriodHeader>>

/** Los 4 números del día para el encabezado de una iniciativa. */
export type InitiativeDayHeader = {
  /** Suma de tareas del día en la iniciativa (todos los usuarios). */
  totalTareas: number
  /** Usuarios con ≥ 1 tarea ese día en la iniciativa. */
  usuarios: number
  /** totalTareas / usuarios (0 sin usuarios, sin dividir por cero). */
  avgTareasPorUsuario: number
  /** Media ponderada por tareas (null sin tareas). */
  avgTareaSeconds: number | null
  /** Media de baches por usuario (0 sin usuarios). */
  avgBacheSeconds: number
  /** Tramo mañana (ausente sin datos del tramo). */
  manana?: InitiativePeriodHeader
  /** Tramo tarde (ausente sin datos del tramo). */
  tarde?: InitiativePeriodHeader
}

/**
 * Tramo al que pertenece un INICIO (ms UTC) — ventanas EXACTAS de exceso
 * (`excessPeriodOfSecondsOfDay` + `msToArtDaySeconds`, borde = no cuenta):
 * mañana 09:15–13:00, tarde 14:00–17:00 ART. Lo que arranca fuera de los dos
 * períodos (o sin fecha válida) → null (solo cuenta para el Día).
 */
export function initiativePeriodOfStartMs(startMs: number): InitiativePeriodKey | null {
  if (!Number.isFinite(startMs)) return null
  const period = excessPeriodOfSecondsOfDay(msToArtDaySeconds(startMs))
  if (period === "morning") return "manana"
  if (period === "afternoon") return "tarde"
  return null
}

/** Título del encabezado por vista (fuente ÚNICA de labels para la UI). */
export function initiativeHeaderTitle(period: InitiativePeriodKey | "dia"): string {
  if (period === "manana") return "Promedio de mañana"
  if (period === "tarde") return "Promedio de tarde"
  return "Promedio del día"
}

/**
 * Agrega las stats de los usuarios activos de UN día al encabezado:
 * `totalTareas` = suma, `avgTareasPorUsuario` = total / usuarios,
 * `avgTareaSeconds` = media ponderada por tareas, `avgBacheSeconds` =
 * media por usuario. Vacío → ceros (nunca NaN, nunca throw).
 */
export function computeInitiativeDayHeader(
  users: ReadonlyArray<InitiativeDayUserStat>,
): InitiativeDayHeader {
  const usuarios = users.length
  const totalTareas = users.reduce((sum, user) => sum + Math.max(0, user.tareas), 0)
  if (usuarios === 0 || totalTareas === 0) {
    return {
      totalTareas,
      usuarios,
      avgTareasPorUsuario: 0,
      avgTareaSeconds: null,
      avgBacheSeconds:
        usuarios === 0
          ? 0
          : users.reduce((sum, user) => sum + Math.max(0, user.baches), 0) / usuarios,
    }
  }
  const workSeconds = users.reduce(
    (sum, user) => sum + (user.promedio ?? 0) * Math.max(0, user.tareas),
    0,
  )
  const bacheSeconds = users.reduce((sum, user) => sum + Math.max(0, user.baches), 0)
  return {
    totalTareas,
    usuarios,
    avgTareasPorUsuario: totalTareas / usuarios,
    avgTareaSeconds: workSeconds / totalTareas,
    avgBacheSeconds: bacheSeconds / usuarios,
  }
}

/**
 * Label del promedio por usuario ("5" entero, "4.5" fraccionario con 1
 * decimal — misma regla que `formatInitiativeTaskSummary`).
 */
export function formatAvgTasksPerUser(avg: number): string {
  if (!Number.isFinite(avg)) return "—"
  const clamped = Math.max(0, avg)
  return Number.isInteger(clamped) ? String(clamped) : clamped.toFixed(1)
}

/** Fila mínima de entrega para el fold por día (compatible con `InitiativeDeliveryRow`). */
export type InitiativeDayDelivery = DeliveryLike & {
  art_date: string
  rpc_username: string
}

/**
 * Matches ya cargados para el scope (el caller los reutiliza, 0 queries de
 * más): clave = username normalizado. Solo se lee `status`/`personId` —
 * estructural a propósito (sin importar el repo, client-safe).
 */
export type InitiativeDayMatches = ReadonlyMap<
  string,
  { status: string; personId?: string | null }
>

/**
 * Encabezados por día (YYYY-MM-DD → header) desde las entregas scoped de la
 * iniciativa — TODAS las células, sin filtro (independiente de la célula
 * vista). Agrupa por día y por usuario (persona matcheada cuando hay match,
 * si no el username) y agrega con `aggregateMemberDeliveries` (puro, sin
 * reuniones/cobertura/justificados — ver riesgo documentado en el llamado).
 *
 * Además del header del DÍA (sin cambios), calcula los tramos mañana/tarde
 * desde las MISMAS entregas: parte las filas de cada usuario por el tramo de
 * su INICIO derivado (`submitted_at − duration_seconds`, vía `toInterval`) y
 * agrega cada subset con la misma capa canónica (`aggregateMemberDeliveries`
 * + `computeInitiativeDayHeader`, filtro tareas ≥ 1). Attach solo si el
 * tramo tiene datos.
 *
 * Vacío → mapa vacío (el caller pinta ceros/"sin datos", nunca rompe).
 */
export function headersFromDeliveries(
  deliveries: ReadonlyArray<InitiativeDayDelivery>,
  matches?: InitiativeDayMatches,
  /**
   * Tolerancia intra de la iniciativa (085, modelo planilla 2026-11-13): el
   * bache de cada tarea es su remanente `net − M`. Ausente/0 = histórico.
   */
  intraToleranceSeconds?: number | null,
): Map<string, InitiativeDayHeader> {
  const byDate = new Map<string, InitiativeDayDelivery[]>()
  for (const row of deliveries) {
    const list = byDate.get(row.art_date)
    if (list) list.push(row)
    else byDate.set(row.art_date, [row])
  }
  const out = new Map<string, InitiativeDayHeader>()
  for (const [date, rows] of byDate) {
    const byUser = new Map<string, InitiativeDayDelivery[]>()
    for (const row of rows) {
      const username = normalizeDeliveryUsername(row.rpc_username)
      const match = matches?.get(username)
      const key =
        match && match.status === "matched" && match.personId
          ? `person:${match.personId}`
          : `rpc:${username}`
      const list = byUser.get(key)
      if (list) list.push(row)
      else byUser.set(key, [row])
    }
    const stats = [...byUser.values()].map((userRows) => aggregateMemberDeliveries(userRows, undefined, intraToleranceSeconds))
    const header = computeInitiativeDayHeader(
      stats.filter((stat) => stat.tareas >= 1),
    )
    // Tramos (mañana/tarde): las MISMAS entregas, partidas por el tramo de su
    // INICIO derivado y agregadas con la misma capa canónica que el día.
    const periodUsers: Record<InitiativePeriodKey, InitiativeDayUserStat[]> = {
      manana: [],
      tarde: [],
    }
    for (const userRows of byUser.values()) {
      for (const period of INITIATIVE_PERIOD_KEYS) {
        const subset = userRows.filter((row) => {
          const interval = toInterval(row.submitted_at, row.duration_seconds)
          return interval !== null && initiativePeriodOfStartMs(interval.startMs) === period
        })
        if (subset.length === 0) continue
        const stat = aggregateMemberDeliveries(subset, undefined, intraToleranceSeconds)
        if (stat.tareas >= 1) periodUsers[period].push(stat)
      }
    }
    for (const period of INITIATIVE_PERIOD_KEYS) {
      if (periodUsers[period].length > 0) {
        header[period] = computeInitiativeDayHeader(periodUsers[period])
      }
    }
    out.set(date, header)
  }
  return out
}

/**
 * Baches de UN tramo desde los gaps de la timeline: solo los que el modelo de
 * pausas cuenta como bache (regla padre R4.3, `parentNetSeconds >= 600`) y NO
 * cubiertos (un covered es switch: la persona siguió trabajando en otra
 * iniciativa, no es inactividad). Mismo criterio para el PROMEDIO del encabezado
 * y para el dato de la fila del badge, así el "X de bache vs Y promedio" se
 * lee contra el mismo número que la columna "Bache" y el donut de la card.
 */
function periodBacheSecondsOf(timeline: DayTimeline, period: InitiativePeriodKey): number {
  let baches = 0
  for (const gap of timeline.gaps) {
    if ((gap.coveredByInitiative?.length ?? 0) > 0 || gap.coveredBySwitch === true) continue
    const parentNet = gap.parentNetSeconds ?? gap.seconds
    if (Math.max(0, parentNet) < BACHE_MIN_SECONDS) continue
    if (initiativePeriodOfStartMs(new Date(gap.fromIso).getTime()) !== period) continue
    baches += Math.max(0, gap.seconds)
  }
  return baches
}

/**
 * Tramos (mañana/tarde) de UN día de planilla desde las timelines YA
 * cargadas (`day.timelines`, 0 queries nuevas):
 * - **tareas del tramo** por miembro = `intervals` con `isIdle !== true &&
 *   isBache !== true` cuyo inicio cae en el tramo (1 intervalo = 1 tarea — el
 *   builder unificado ya deduplica ventana/fila);
 * - **promedio del tramo** = Σ durationSeconds de esos intervalos / tareas;
 * - **baches del tramo** por miembro = Σ `gap.seconds` de gaps cuyo inicio
 *   cae en el tramo y que el modelo de pausas cuenta como bache (regla padre
 *   R4.3: `Math.max(0, gap.parentNetSeconds ?? gap.seconds) >=
 *   BACHE_MIN_SECONDS`) y que NO están cubiertos (un Covered es switch: la
 *   persona siguió trabajando, no es inactividad — misma exclusión que el
 *   donut de la card y que el bache canónico del día, `stats.baches`);
 *   solo se suman para miembros con ≥ 1 tarea en el tramo (misma convención
 *   del día: los usuarios sin tareas no aportan);
 * - `usuarios` = miembros con ≥ 1 tarea en el tramo.
 *
 * El filtro de covered es lo que hace que el PROMEDIO del tramo sea
 * comparable con el número de la fila: sin él, un tramo con switches
 * inflaba el promedio del encabezado mientras la columna "Bache" y el badge
 * de la misma fila describían otro número (auditoría de promedios/badges
 * 2026-09-30).
 *
 * Attach solo tramos con datos (≥ 1 usuario); el Día no participa.
 */
export function initiativePeriodHeadersFromTimelines(
  timelines: Readonly<Record<string, DayTimeline | null>>,
): InitiativeDayPeriods {
  const users: Record<InitiativePeriodKey, InitiativeDayUserStat[]> = { manana: [], tarde: [] }
  for (const timeline of Object.values(timelines)) {
    if (!timeline) continue
    const taskIntervals = timeline.intervals.filter(
      (interval) => interval.isIdle !== true && interval.isBache !== true,
    )
    for (const period of INITIATIVE_PERIOD_KEYS) {
      const inPeriod = taskIntervals.filter(
        (interval) => initiativePeriodOfStartMs(new Date(interval.startIso).getTime()) === period,
      )
      if (inPeriod.length === 0) continue
      const tareas = inPeriod.length
      const seconds = inPeriod.reduce(
        (sum, interval) => sum + Math.max(0, interval.durationSeconds),
        0,
      )
      const baches = periodBacheSecondsOf(timeline, period)
      users[period].push({ tareas, promedio: seconds / tareas, baches })
    }
  }
  const out: InitiativeDayPeriods = {}
  for (const period of INITIATIVE_PERIOD_KEYS) {
    if (users[period].length === 0) continue
    out[period] = computeInitiativeDayHeader(users[period])
  }
  return out
}

/**
 * Stats de UN miembro por tramo desde su timeline YA cargada (0 queries) —
 * para los badges de desvío del tramo seleccionado, planilla Y plataforma
 * (los builders `buildDayTimeline` y `buildUnifiedDayTimeline` setean los
 * MISMOS flags `isIdle`/`isBache` en intervals y `parentNetSeconds` en
 * gaps):
 * - **tareas del tramo** = `intervals` con `isIdle !== true && isBache !==
 *   true` cuyo inicio cae en el tramo (1 intervalo = 1 tarea);
 * - **promedio del tramo** = Σ durationSeconds de esos intervalos / tareas
 *   (null sin tareas);
 * - **baches del tramo** = Σ `gap.seconds` de gaps cuyo inicio cae en el
 *   tramo y que el modelo de pausas cuenta como bache (regla padre R4.3:
 *   `Math.max(0, gap.parentNetSeconds ?? gap.seconds) >=
 *   BACHE_MIN_SECONDS`), sin covered (switch ≠ bache, mismo criterio que
 *   `periodBacheSecondsOf` y que el promedio del encabezado) — se suman para
 *   TODOS los miembros con timeline, un bache es un bache aunque el miembro
 *   no tenga tareas en el tramo.
 *
 * El tramo entra SOLO con ≥ 1 tarea O ≥ 1 bache en él: un miembro con 0
 * tareas y 0 baches en Mañana queda FUERA (sin entrada → la vista cae al
 * fallback del Día). null/ausente → objeto vacío (nunca throw).
 */
export function initiativePeriodUserStatsFromTimeline(
  timeline: DayTimeline | null,
): Partial<Record<InitiativePeriodKey, InitiativeDayUserStat>> {
  const out: Partial<Record<InitiativePeriodKey, InitiativeDayUserStat>> = {}
  if (!timeline) return out
  for (const period of INITIATIVE_PERIOD_KEYS) {
    const inPeriod = timeline.intervals.filter(
      (interval) =>
        interval.isIdle !== true &&
        interval.isBache !== true &&
        initiativePeriodOfStartMs(new Date(interval.startIso).getTime()) === period,
    )
    const baches = periodBacheSecondsOf(timeline, period)
    if (inPeriod.length === 0 && baches === 0) continue
    const tareas = inPeriod.length
    const seconds = inPeriod.reduce((sum, interval) => sum + Math.max(0, interval.durationSeconds), 0)
    out[period] = { tareas, promedio: tareas === 0 ? null : seconds / tareas, baches }
  }
  return out
}

/**
 * Encabezado de un día de PLANILLA: el MISMO `computeInitiativeDayHeader` de
 * siempre sobre `day.ranked` (el cálculo del Día no cambia) + los tramos
 * derivados de `day.timelines` YA cargadas (0 queries nuevas). Fuente ÚNICA
 * compartida por `getSheetGlobalDayHeaders` y los fallbacks de las páginas
 * /seguimiento y /pm/seguimiento (paridad por construcción).
 */
export function computeSheetInitiativeDayHeader(day: {
  ranked: ReadonlyArray<{ stats: InitiativeDayUserStat }>
  timelines: Readonly<Record<string, DayTimeline | null>>
}): InitiativeDayHeader {
  const header = computeInitiativeDayHeader(day.ranked.map((r) => r.stats))
  const periods = initiativePeriodHeadersFromTimelines(day.timelines)
  if (periods.manana) header.manana = periods.manana
  if (periods.tarde) header.tarde = periods.tarde
  return header
}
