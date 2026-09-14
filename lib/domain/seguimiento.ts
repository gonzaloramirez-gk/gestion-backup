/**
 * Seguimiento de supervisores — agregaciones puras sobre entregas de
 * iniciativas (sin I/O: testeable con node:test, importable desde UI).
 *
 * Reglas (validadas con el usuario):
 * - Deduplicación de intentos: por task_id gana la fila de MAYOR
 *   attempt_number; desempate por MAYOR submitted_at.
 * - Baches: tareas ordenadas por inicio derivado
 *   (inicio = submitted_at − duration_seconds); gap = inicio_{n+1} − fin_n;
 *   se suman los gaps > 0 y los negativos se clampean a 0 (overlap, nunca
 *   resta). Todo intradía: las filas ya vienen particionadas por art_date.
 * - Ranking peor-primero: miembros en cero (sin entregas) primeros con flag,
 *   luego menos tareas → promedio más lento → más bache.
 * - Cross-fuente (Sheets + Supabase): `buildUnifiedDayTimeline` mergea las
 *   ventanas de planilla con las entregas Supabase en UNA lista ordenada con
 *   tags de fuente y corre la misma detección de switches sobre el conjunto.
 *   Ahí SÍ los huecos cubiertos se excluyen de los totales (ver su doc).
 */

import type { TaskWindow } from "./sheet"
import { BREAK_WINDOWS_SEC, overlapWithBreaksSec } from "./baches"

export type DeliveryLike = {
  task_id: string
  submitted_at: string
  duration_seconds: number
  attempt_number: number
  /** Initiative that produced the delivery (absent = legacy/unlinked row). */
  schema_id?: string | null
  /** Initiative display name from the catalog join (absent = unknown). */
  initiative_name?: string | null
}

/** La RPC trae duration_seconds como STRING numérico — parseo en el borde. */
export function parseDurationSeconds(raw: string | number | null | undefined): number {
  if (typeof raw === "number") return Number.isFinite(raw) && raw >= 0 ? raw : 0
  if (typeof raw !== "string") return 0
  const parsed = Number(raw.trim())
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
}

/**
 * Clave de deduplicación: (schema_id, task_id) — el mismo task_id puede
 * existir en dos iniciativas (el event_id de la RPC es único POR iniciativa,
 * no global) y son trabajos distintos que NO deben colapsar entre sí. Las
 * filas sin schema (legacy) comparten el bucket de schema vacío, igual que
 * el comportamiento anterior por task_id solo. Serializada como par (nunca
 * concatenación cruda: `"ab"+"c"` y `"a"+"bc"` colisionarían en `"abc"`).
 */
export function dedupeKey(row: DeliveryLike): string {
  return JSON.stringify([row.schema_id ?? null, row.task_id])
}

/**
 * Deduplica intentos: por (schema_id, task_id) conserva la fila de mayor
 * attempt_number; a igual attempt, la de mayor submitted_at (comparado como
 * MILISEGUNDOS, no como string: la RPC mezcla `…T…Z` y `… …+00` y el orden
 * lexicográfico no equivale al cronológico entre formatos distintos).
 */
export function dedupeDeliveries<T extends DeliveryLike>(rows: T[]): T[] {
  const best = new Map<string, T>()
  for (const row of rows) {
    const current = best.get(dedupeKey(row))
    if (
      !current ||
      row.attempt_number > current.attempt_number ||
      (row.attempt_number === current.attempt_number &&
        new Date(row.submitted_at).getTime() > new Date(current.submitted_at).getTime())
    ) {
      best.set(dedupeKey(row), row)
    }
  }
  return [...best.values()]
}

export type TaskInterval = { startMs: number; endMs: number }

/** Inicio derivado de una entrega: submitted_at − duration_seconds. */
export function toInterval(submittedAt: string, durationSeconds: number): TaskInterval | null {
  const endMs = new Date(submittedAt).getTime()
  if (Number.isNaN(endMs)) return null
  return { startMs: endMs - Math.max(0, durationSeconds) * 1000, endMs }
}

/**
 * Suma de baches (segundos) de intervalos ordenados por inicio, con waterfill:
 * el cursor es el MÁXIMO fin visto (no el fin del intervalo anterior), así los
 * intervalos anidados no generan baches fantasma. Gaps ≤ 0 (overlap o
 * contigüidad) aportan 0 — clamp, nunca restan.
 */
export function sumGaps(intervals: TaskInterval[]): number {
  if (intervals.length === 0) return 0
  const ordered = [...intervals].sort((a, b) => a.startMs - b.startMs)
  let total = 0
  let cursor = ordered[0].endMs
  for (let i = 1; i < ordered.length; i++) {
    total += Math.max(0, (ordered[i].startMs - cursor) / 1000)
    cursor = Math.max(cursor, ordered[i].endMs)
  }
  return total
}

/**
 * Suma de baches con exclusiones de jornada: GRACIA DE ALMUERZO + BREAKS
 * oficiales (misma lógica que iniciativas — task-sheets effectiveGapSeconds).
 * El overlap de cada gap con la ventana de almuerzo (12:55–14:05 ART, con
 * gracia) y con los breaks (11:00–11:15 / 16:00–16:15 ART, SIN gracia) no es
 * bache. Mismo waterfill que sumGaps; las exclusiones se restan del gap bruto
 * ANTES de sumar (y de avanzar el cursor se encarga el gap bruto — el tiempo
 * de la exclusión es real transcurrido, solo no se penaliza).
 */
export function sumGapsLunchAware(intervals: TaskInterval[]): number {
  if (intervals.length === 0) return 0
  const ordered = [...intervals].sort((a, b) => a.startMs - b.startMs)
  let total = 0
  let cursor = ordered[0].endMs
  for (let i = 1; i < ordered.length; i++) {
    const fromSec = msToArtDaySeconds(cursor)
    const toSec = msToArtDaySeconds(ordered[i].startMs)
    const lunchOverlap = Math.max(0, Math.min(toSec, LUNCH_GRACE_END_SEC) - Math.max(fromSec, LUNCH_GRACE_START_SEC))
    const breakOverlap = overlapWithBreaksSec(fromSec, toSec)
    total += Math.max(0, (ordered[i].startMs - cursor) / 1000 - lunchOverlap - breakOverlap)
    cursor = Math.max(cursor, ordered[i].endMs)
  }
  return total
}

export type MemberDayStats = {
  /** COUNT DISTINCT task_id (intentos deduplicados). */
  tareas: number
  /** AVG de las duraciones deduplicadas; null sin entregas. */
  promedio: number | null
  /** Suma de baches intradía en segundos (gaps > 0, clamp a 0). */
  baches: number
  /** Filas crudas − tareas distintas (intentos extra). */
  reintentos: number
  /** MAX submitted_at; null sin entregas. */
  ultima: string | null
}

/**
 * Agrega las entregas crudas de UN miembro en UN (art_date, schema_id):
 * deduce intentos, promedia, suma baches, cuenta reintentos.
 */
export function aggregateMemberDeliveries<T extends DeliveryLike>(rows: T[]): MemberDayStats {
  if (rows.length === 0) {
    return { tareas: 0, promedio: null, baches: 0, reintentos: 0, ultima: null }
  }
  const unique = dedupeDeliveries(rows)
  const durations = unique.map((row) => row.duration_seconds)
  const promedio = durations.reduce((acc, d) => acc + d, 0) / durations.length
  const intervals: TaskInterval[] = []
  for (const row of unique) {
    const interval = toInterval(row.submitted_at, row.duration_seconds)
    if (interval) intervals.push(interval)
  }
  // Última entrega: MAX sobre las filas DEDUPLICADAS con fecha válida
  // (comparado en ms — mezcla de formatos `T…Z` / ` …+00` —, no sobre las
  // filas crudas ni como string). Sin fechas válidas → null.
  let ultima: string | null = null
  let ultimaMs = Number.NEGATIVE_INFINITY
  for (const row of unique) {
    const ms = new Date(row.submitted_at).getTime()
    if (!Number.isFinite(ms)) continue
    if (ultima === null || ms > ultimaMs) {
      ultima = row.submitted_at
      ultimaMs = ms
    }
  }
  return {
    tareas: unique.length,
    promedio,
    baches: sumGapsLunchAware(intervals),
    reintentos: rows.length - unique.length,
    ultima,
  }
}

export type RankedMember<TStats extends MemberDayStats = MemberDayStats> = {
  key: string
  stats: TStats
  /** true = sin entregas ese día (va primero, visible, nunca silencioso). */
  sinEntregas: boolean
}

/**
 * Ranking peor-primero: miembros en cero primeros (flag sinEntregas), luego
 * menos tareas → promedio más lento (mayor AVG; null al final) → más bache.
 */
export function rankMembers<TStats extends MemberDayStats>(entries: Array<{ key: string; stats: TStats }>): Array<RankedMember<TStats>> {
  const ranked: Array<RankedMember<TStats>> = entries.map((entry) => ({
    key: entry.key,
    stats: entry.stats,
    sinEntregas: entry.stats.tareas === 0,
  }))
  ranked.sort((a, b) => {
    if (a.sinEntregas !== b.sinEntregas) return a.sinEntregas ? -1 : 1
    if (a.stats.tareas !== b.stats.tareas) return a.stats.tareas - b.stats.tareas
    const avgA = a.stats.promedio ?? Number.NEGATIVE_INFINITY
    const avgB = b.stats.promedio ?? Number.NEGATIVE_INFINITY
    if (avgA !== avgB) return avgB - avgA
    return b.stats.baches - a.stats.baches
  })
  return ranked
}

// -- Timeline del día por miembro (visual /seguimiento) -----------------------
// Solo presentación: la agregación (dedupe, waterfill, intervalos) es la misma
// ya verificada de arriba — acá se expone por segmento para dibujar la barra
// trabajo-vs-bache. El merge visual de trabajos < 2 min NO va en datos: lo
// hace el render (member-timeline.tsx), igual que task-sheet-detail.

/**
 * Umbrales de severidad de bache (mismos que task-sheet-detail): micro ≤ 5 min
 * (ruido), descanso ≤ 30 min (ámbar), descanso largo > 30 min (rojo).
 */
export const TIMELINE_MICRO_MAX_SECONDS = 5 * 60
export const TIMELINE_REST_MAX_SECONDS = 30 * 60

export type DayTimelineSeverity = "micro" | "descanso" | "descanso-largo"

export function getDayTimelineSeverity(seconds: number): DayTimelineSeverity {
  if (seconds <= TIMELINE_MICRO_MAX_SECONDS) return "micro"
  if (seconds <= TIMELINE_REST_MAX_SECONDS) return "descanso"
  return "descanso-largo"
}

export type DayTimelineInterval = {
  taskId: string
  startIso: string
  endIso: string
  durationSeconds: number
  attemptNumber: number
  /**
   * Initiative that produced the task. Supabase = schema_id crudo;
   * Sheets = clave namespaced `sheets:{taskId}` (ver sheetInitiativeKey);
   * null = legacy/unlinked row. Usar `source` para distinguir la fuente al
   * mostrar (el nombre va en initiativeName/taskTitle).
   */
  schemaId: string | null
  /** Initiative display name (null = unknown). */
  initiativeName: string | null
  /** Fuente del intervalo (solo la setea buildUnifiedDayTimeline). */
  source?: UnifiedSource
  /** Título de la tarea de planilla (solo source sheets, null si se ignora). */
  taskTitle?: string | null
}

export type DayTimelineGap = {
  fromIso: string
  toIso: string
  /** Segundos exactos del bache (para formateo preciso). */
  seconds: number
  /** Minutos redondeados (para rankings y copy corto). */
  minutes: number
  severity: DayTimelineSeverity
  /**
   * true = el hueco queda explicado por un cambio de iniciativa (la persona
   * siguió trabajando en otra iniciativa, de CUALQUIER fuente — ver
   * buildUnifiedDayTimeline). En buildDayTimeline es solo flag visual (NO
   * cambia los totales); en la timeline unificada excluye de gapSeconds.
   */
  coveredBySwitch: boolean
  /**
   * Fuente que cubre el hueco (solo cuando coveredBySwitch): la fuente del
   * otro lado del hueco, o "cross" cuando el hueco cruza de una fuente a la
   * otra. null = hueco real o sin cobertura.
   */
  coveringSource?: UnifiedSource | "cross" | null
  /** Nombre de la iniciativa origen del switch (para el tooltip A→B). */
  coverFromName?: string | null
  /** Nombre de la iniciativa destino del switch (para el tooltip A→B). */
  coverToName?: string | null
}

/** Cambio de iniciativa dentro del día de UNA persona (misma art_date). */
export type InitiativeSwitch = {
  fromSchema: string
  toSchema: string
  fromName: string | null
  toName: string | null
  /** Inicio del primer intervalo en la iniciativa destino. */
  atIso: string
  /**
   * Inicio del intervalo donde la iniciativa origen reaparece (retorno
   * A→B→A); null = sin retorno (se quedó en el destino).
   */
  returnedAtIso: string | null
  /**
   * Segundos entre el fin de cobertura previo y el inicio en el destino
   * (el hueco que el cambio explica, almuerzo incluido si lo cruza).
   */
  coveringSeconds: number
  /** true = hueco explicado < 2 min (ruido, pero se reporta igual). */
  micro: boolean
}

/** Intervalo mínimo para detectar cambios (ms numéricos, nunca strings). */
export type SwitchInterval = {
  startMs: number
  endMs: number
  schemaId: string | null | undefined
  initiativeName?: string | null | undefined
}

/** Umbral de micro-switch: menos de 2 min entre iniciativas. */
export const SWITCH_MICRO_SECONDS = 2 * 60

/**
 * Detecta cambios de iniciativa sobre intervalos YA ordenados por startMs
 * (números, nunca strings — el orden lexicográfico no equivale al
 * cronológico entre formatos `T…Z` / ` …+00`).
 *
 * Regla: start_B > último fin visto (cursor waterfill) y schema distinto =
 * switch. Los intervalos anidados (no extienden cobertura) se ignoran; los
 * solapados que extienden actualizan la iniciativa actual sin emitir switch.
 * Si la iniciativa origen reaparece más tarde, el switch abierto se cierra
 * con returnedAtIso (retorno). Las filas sin schema (unlinked) extienden
 * cobertura pero nunca emiten switches ni cambian la iniciativa actual.
 */
export function detectInitiativeSwitches(sorted: SwitchInterval[]): InitiativeSwitch[] {
  const switches: InitiativeSwitch[] = []
  let cursor = Number.NEGATIVE_INFINITY
  let current: string | null = null
  let currentName: string | null = null
  let started = false
  for (const item of sorted) {
    if (!Number.isFinite(item.startMs) || !Number.isFinite(item.endMs)) continue
    const schema = item.schemaId ?? null
    const name = item.initiativeName ?? null
    if (schema === null) {
      if (item.endMs > cursor) cursor = item.endMs
      continue
    }
    if (!started || current === null) {
      started = true
      current = schema
      currentName = name
      cursor = item.endMs
      continue
    }
    if (item.endMs <= cursor) continue
    if (item.startMs > cursor && schema !== current) {
      const coveringSeconds = Math.max(0, (item.startMs - cursor) / 1000)
      const atIso = new Date(item.startMs).toISOString()
      const next: InitiativeSwitch = {
        fromSchema: current,
        toSchema: schema,
        fromName: currentName,
        toName: name,
        atIso,
        returnedAtIso: null,
        coveringSeconds,
        micro: coveringSeconds < SWITCH_MICRO_SECONDS,
      }
      switches.push(next)
      // Retorno: la iniciativa origen de cualquier switch abierto que
      // reaparece como destino queda cerrada en este instante.
      for (const open of switches) {
        if (open !== next && open.returnedAtIso === null && open.fromSchema === schema) {
          open.returnedAtIso = atIso
        }
      }
    }
    current = schema
    currentName = name
    cursor = item.endMs
  }
  return switches
}

/**
 * Gracia de almuerzo — MISMA ventana que task-sheets.ts (12:55–14:05 ART):
 * los tramos de los gaps que caen dentro de la ventana NO son baches. Se
 * restan del gap efectivo y se exponen aparte en `lunchWindows` para que el
 * render los pinte (color chart-5 "almuerzo") sin contaminar los totales.
 */
export const LUNCH_GRACE_START_SEC = (12 * 60 + 55) * 60 // 12:55 ART
export const LUNCH_GRACE_END_SEC = (14 * 60 + 5) * 60 // 14:05 ART

/**
 * Medianoche ART (en ms UTC) del día que contiene el instante `ms`. ART =
 * UTC−3 FIJO (Argentina no tiene DST, lib/domain/date.ts) — misma asunción
 * que isoToDaySeconds en task-sheets.ts. La medianoche ART de un día es
 * 03:00 UTC de ese día.
 */
function artDayUtcMidnightMs(ms: number): number {
  const art = new Date(ms - 3 * 3600 * 1000)
  return Date.UTC(art.getUTCFullYear(), art.getUTCMonth(), art.getUTCDate(), 3)
}

/** Segundos desde medianoche ART de un instante (para la ventana de almuerzo). */
function msToArtDaySeconds(ms: number): number {
  return (ms - artDayUtcMidnightMs(ms)) / 1000
}

export type DayTimelineLunchWindow = {
  fromIso: string
  toIso: string
  /** Segundos del tramo que cae en la ventana de almuerzo (12:55–14:05 ART). */
  seconds: number
}

/** Break oficial de la jornada dentro de un gap (11:00–11:15 / 16:00–16:15 ART). */
export type DayTimelineBreakWindow = {
  fromIso: string
  toIso: string
  /** Segundos del tramo que cae en el break (SIN gracia). */
  seconds: number
}

/**
 * Parte el hueco [cursorMs, nextStartMs] en tramos efectivos que excluyen la
 * ventana de almuerzo (12:55–14:05 ART) y los breaks oficiales (11:00–11:15 /
 * 16:00–16:15 ART, SIN gracia) — misma evaluación en hora ART que
 * effectiveGapSeconds de task-sheets: un gap que cruza una exclusión no se
 * dibuja como un bloque continuo cuando solo una parte es bache. Devuelve los
 * tramos con sus ms UTC + la ventana de almuerzo + las ventanas de break (una
 * por break pisado, en orden cronológico). Helper compartido por
 * buildDayTimeline y buildUnifiedDayTimeline (misma matemática, un solo lugar).
 *
 * El tramo gris de break es SOLO el pedazo de break que cae DENTRO de un gap:
 * si la persona trabajó en ese horario no hay hueco y no se emite nada.
 */
function splitGapByWindows(
  cursorMs: number,
  nextStartMs: number,
): {
  pieces: Array<{ startMs: number; endMs: number; seconds: number }>
  lunch: DayTimelineLunchWindow | null
  breaks: DayTimelineBreakWindow[]
} {
  // Ventanas evaluadas en hora ART del día (mismo cómputo que
  // effectiveGapSeconds de task-sheets: overlap = min(to, FIN) − max(from, INICIO)).
  const fromSec = msToArtDaySeconds(cursorMs)
  const toSec = msToArtDaySeconds(nextStartMs)
  const dayMidnightMs = artDayUtcMidnightMs(cursorMs)
  const isoSec = (sec: number): string => new Date(dayMidnightMs + sec * 1000).toISOString()

  const lunchOverlap = Math.max(0, Math.min(toSec, LUNCH_GRACE_END_SEC) - Math.max(fromSec, LUNCH_GRACE_START_SEC))
  let lunch: DayTimelineLunchWindow | null = null
  if (lunchOverlap > 0) {
    lunch = {
      fromIso: isoSec(Math.max(fromSec, LUNCH_GRACE_START_SEC)),
      toIso: isoSec(Math.min(toSec, LUNCH_GRACE_END_SEC)),
      seconds: lunchOverlap,
    }
  }

  const breaks: DayTimelineBreakWindow[] = []
  for (const window of BREAK_WINDOWS_SEC) {
    const startSec = Math.max(fromSec, window.startSec)
    const endSec = Math.min(toSec, window.endSec)
    if (endSec <= startSec) continue
    breaks.push({ fromIso: isoSec(startSec), toIso: isoSec(endSec), seconds: endSec - startSec })
  }

  // Exclusión total (almuerzo + breaks) recortada al gap: se recorren en orden
  // y se arma el complemento (los tramos efectivos). Reemplaza los dos `if`
  // hardcodeados del almuerzo por un walk genérico — misma matemática.
  const exclusions: Array<{ startSec: number; endSec: number }> = [
    { startSec: Math.max(fromSec, LUNCH_GRACE_START_SEC), endSec: Math.min(toSec, LUNCH_GRACE_END_SEC) },
    ...BREAK_WINDOWS_SEC.map((window) => ({
      startSec: Math.max(fromSec, window.startSec),
      endSec: Math.min(toSec, window.endSec),
    })),
  ]
    .filter((window) => window.endSec > window.startSec)
    .sort((a, b) => a.startSec - b.startSec)

  const ranges: Array<{ startSec: number; endSec: number }> = []
  let cursorSec = fromSec
  for (const window of exclusions) {
    if (window.startSec > cursorSec) ranges.push({ startSec: cursorSec, endSec: Math.min(window.startSec, toSec) })
    cursorSec = Math.max(cursorSec, window.endSec)
  }
  if (cursorSec < toSec) ranges.push({ startSec: cursorSec, endSec: toSec })

  if (ranges.length === 0 && lunch === null && breaks.length === 0) {
    // Gap que cruza medianoche ART (edge raro, turnos trasnoche): los
    // segundos-del-día no son comparables entre días (fromSec > toSec) y el
    // rango {fromSec, toSec} daría segundos negativos que el loop de abajo
    // descartaría — el hueco DESAPARECERÍA del timeline pero seguiría
    // contado en aggregateMemberDeliveries. Se reporta el tramo absoluto.
    const seconds = Math.max(0, (nextStartMs - cursorMs) / 1000)
    const pieces: Array<{ startMs: number; endMs: number; seconds: number }> = []
    if (seconds > 0) pieces.push({ startMs: cursorMs, endMs: nextStartMs, seconds })
    return { pieces, lunch, breaks }
  }
  const pieces: Array<{ startMs: number; endMs: number; seconds: number }> = []
  for (const range of ranges) {
    const pieceSeconds = Math.max(0, range.endSec - range.startSec)
    if (pieceSeconds <= 0) continue
    pieces.push({
      startMs: dayMidnightMs + range.startSec * 1000,
      endMs: dayMidnightMs + range.endSec * 1000,
      seconds: pieceSeconds,
    })
  }
  return { pieces, lunch, breaks }
}

export type DayTimeline = {
  /** Un intervalo por tarea ganadora, ordenado por inicio. */
  intervals: DayTimelineInterval[]
  /** Baches entre intervalos (waterfill), en orden cronológico. */
  gaps: DayTimelineGap[]
  /**
   * Tramos de los gaps que caen dentro de la ventana de almuerzo (1 por gap
   * si aplica, en orden cronológico). NO son baches: no suman a los totales.
   */
  lunchWindows: DayTimelineLunchWindow[]
  /**
   * Tramos de los gaps que caen dentro de un break oficial (11:00–11:15 /
   * 16:00–16:15 ART, sin gracia), 1 por break pisado y en orden cronológico.
   * NO son baches: no suman a los totales. El render los pinta en el mismo
   * gris del almuerzo con tooltip "Break".
   */
  breakWindows: DayTimelineBreakWindow[]
  /**
   * Cobertura DINÁMICA: [min inicio, max fin] de los intervalos. Los datos
   * traen cualquier horario (turnos, trasnoches) — nunca jornada hardcodeada.
   * Null sin entregas válidas.
   */
  coverage: { startIso: string; endIso: string } | null
  totals: {
    workSeconds: number
    /**
     * En buildDayTimeline = TODOS los gaps (el flag coveredBySwitch es solo
     * visual). En buildUnifiedDayTimeline = SOLO gaps reales (los cubiertos
     * van a coveredGapSeconds y no suman).
     */
    gapSeconds: number
    activePct: number
    /**
     * Suma de gaps con coveredBySwitch (solo la setea la timeline
     * unificada). Invariante: sum(gaps.seconds) = gapSeconds +
     * coveredGapSeconds.
     */
    coveredGapSeconds?: number
  }
  /**
   * Cambios de iniciativa del día (orden cronológico, sobre los intervalos
   * REALES — el merge < 2 min es solo visual del render). Vacío sin
   * iniciativas mezcladas o sin entregas.
   */
  switches: InitiativeSwitch[]
}

/**
 * Construye la timeline del día de UN miembro desde sus entregas crudas: por
 * task gana el intento mayor (dedupeDeliveries), inicio = submitted_at −
 * duration (aritmética en ms, nunca strings) y baches con waterfill (cursor =
 * máximo fin visto, clamp a 0 — reutiliza la semántica de sumGaps). La gracia
 * de almuerzo (12:55–14:05 ART, misma ventana que task-sheets.ts) y los
 * breaks oficiales (11:00–11:15 / 16:00–16:15 ART, sin gracia) se restan del
 * gap bruto: los tramos que caen en esas ventanas van a `lunchWindows` /
 * `breakWindows` (no son baches) y el resto queda como gap efectivo.
 */
export function buildDayTimeline<T extends DeliveryLike>(rows: T[]): DayTimeline {
  const empty: DayTimeline = {
    intervals: [],
    gaps: [],
    lunchWindows: [],
    breakWindows: [],
    coverage: null,
    totals: { workSeconds: 0, gapSeconds: 0, activePct: 100 },
    switches: [],
  }
  if (rows.length === 0) return empty

  const unique = dedupeDeliveries(rows)
  const withMs: Array<{ row: T; startMs: number; endMs: number }> = []
  for (const row of unique) {
    const interval = toInterval(row.submitted_at, row.duration_seconds)
    if (!interval) continue
    withMs.push({ row, startMs: interval.startMs, endMs: interval.endMs })
  }
  if (withMs.length === 0) return empty
  withMs.sort((a, b) => a.startMs - b.startMs)

  const intervals: DayTimelineInterval[] = withMs.map(({ row, startMs, endMs }) => ({
    taskId: row.task_id,
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
    durationSeconds: row.duration_seconds,
    attemptNumber: row.attempt_number,
    schemaId: row.schema_id ?? null,
    initiativeName: row.initiative_name ?? null,
  }))

  // Detección sobre intervalos reales (el merge < 2 min es solo visual).
  const switches = detectInitiativeSwitches(
    withMs.map(({ row, startMs, endMs }) => ({
      startMs,
      endMs,
      schemaId: row.schema_id ?? null,
      initiativeName: row.initiative_name ?? null,
    })),
  )

  const gaps: DayTimelineGap[] = []
  const lunchWindows: DayTimelineLunchWindow[] = []
  const breakWindows: DayTimelineBreakWindow[] = []
  let cursor = withMs[0].endMs
  // Iniciativa de la cobertura actual: un gap entre dos iniciativas
  // distintas queda explicado por el switch (coveredBySwitch) sin tocar
  // los totales — misma condición que detectInitiativeSwitches.
  let cursorSchema: string | null = withMs[0].row.schema_id ?? null
  for (let i = 1; i < withMs.length; i++) {
    const rawGapSeconds = (withMs[i].startMs - cursor) / 1000
    const itemSchema: string | null = withMs[i].row.schema_id ?? null
    const coveredBySwitch =
      rawGapSeconds > 0 && itemSchema !== null && cursorSchema !== null && itemSchema !== cursorSchema
    if (rawGapSeconds > 0) {
      const { pieces, lunch, breaks } = splitGapByWindows(cursor, withMs[i].startMs)
      if (lunch) lunchWindows.push(lunch)
      breakWindows.push(...breaks)
      for (const piece of pieces) {
        gaps.push({
          fromIso: new Date(piece.startMs).toISOString(),
          toIso: new Date(piece.endMs).toISOString(),
          seconds: piece.seconds,
          minutes: Math.round(piece.seconds / 60),
          severity: getDayTimelineSeverity(piece.seconds),
          coveredBySwitch,
        })
      }
    }
    // La iniciativa actual sigue la cobertura que se extiende (igual que
    // detectInitiativeSwitches): los intervalos anidados no la cambian.
    const extended = withMs[i].endMs > cursor
    cursor = Math.max(cursor, withMs[i].endMs)
    if (extended && itemSchema !== null) cursorSchema = itemSchema
  }

  let minStart = withMs[0].startMs
  let maxEnd = withMs[0].endMs
  for (const item of withMs) {
    if (item.startMs < minStart) minStart = item.startMs
    if (item.endMs > maxEnd) maxEnd = item.endMs
  }

  const workSeconds = intervals.reduce((sum, interval) => sum + interval.durationSeconds, 0)
  const gapSeconds = gaps.reduce((sum, gap) => sum + gap.seconds, 0)
  const total = workSeconds + gapSeconds

  return {
    intervals,
    gaps,
    lunchWindows,
    breakWindows,
    coverage: { startIso: new Date(minStart).toISOString(), endIso: new Date(maxEnd).toISOString() },
    totals: { workSeconds, gapSeconds, activePct: total === 0 ? 100 : Math.round((workSeconds / total) * 100) },
    switches,
  }
}

// -- Timeline unificada cross-fuente (Sheets + Supabase) ----------------------
// Tracker inteligente: si un usuario deja la tarea A, trabaja en B y vuelve
// a A, el hueco en A NO es bache — es cambio de iniciativa y no suma.
//
// Modelo: por miembro+día se mergean las ventanas de planilla (TaskWindow
// "YYYY-MM-DD HH:MM:SS" en hora local ART) con los intervalos Supabase
// (submitted_at UTC − duration) en UNA lista ordenada con tags de fuente, y
// sobre ella corre la misma detectInitiativeSwitches. Un gap cubierto por
// CUALQUIER intervalo de trabajo (cualquier fuente) queda flagged y EXCLUIDO
// de gapSeconds (diverge de buildDayTimeline a propósito: ahí el flag es
// solo visual para no romper los reportes existentes).
//
// Identidad: las tareas de planilla y los schemas Supabase viven en espacios
// de IDs distintos (sin catálogo que los una), así que la clave unificada los
// namespacia: `sheets:{taskId}` vs schema_id crudo. El cruce de fuentes
// SIEMPRE es switch; Sheets tarea A → Sheets tarea B también (otra tarea);
// Supabase → Supabase es el caso ya existente. El JOIN entre fuentes pasa por
// el roster (ver detectSupabaseLongGaps): planilla keyea por members.id
// directo, Supabase matchea a people.id vía preloadRpcMatches y de ahí a
// members.person_id — la fila del roster ({id, personId}) une ambas.

/** Fuente de un intervalo en la timeline unificada. */
export type UnifiedSource = "sheets" | "supabase"

/** Prefijo del namespace de iniciativas de planilla en la clave unificada. */
export const SHEETS_INITIATIVE_PREFIX = "sheets:"

/** Clave unificada de una tarea de planilla (nunca colisiona con schema_id). */
export function sheetInitiativeKey(taskId: string): string {
  return `${SHEETS_INITIATIVE_PREFIX}${taskId}`
}

/** "YYYY-MM-DD HH:MM:SS" (hora local ART de la planilla) → ms UTC. */
const SHEET_TS_PATTERN = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/

/**
 * Parsea un timestamp de planilla a ms UTC. La planilla entrega hora local
 * ART (UTC−3 fijo, sin DST): el wall 09:00 ART es 12:00 UTC, así que al
 * Date.UTC naive se le SUMAN 3 h. null con formato inválido o rangos
 * imposibles (mes 13, hora 25…).
 */
export function parseSheetTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null
  const match = value.trim().match(SHEET_TS_PATTERN)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null
  const ms = Date.UTC(year, month - 1, day, hour, minute, second) + 3 * 3600 * 1000
  return Number.isFinite(ms) ? ms : null
}

/** Rango [start, end] de planilla a ms UTC; null si algún extremo no parsea o es negativo. */
export function parseSheetRangeMs(
  start: string | null | undefined,
  end: string | null | undefined,
): { startMs: number; endMs: number } | null {
  const startMs = parseSheetTimestampMs(start)
  const endMs = parseSheetTimestampMs(end)
  if (startMs === null || endMs === null || endMs < startMs) return null
  return { startMs, endMs }
}

/** Overlap ESTRICTO de interiores (tocarse en el borde = contiguo, no cubre). */
export function intervalsOverlapMs(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd
}

/** Un intervalo de trabajo con su fuente — la unidad de la lista unificada. */
export type UnifiedInterval = {
  startMs: number
  endMs: number
  source: UnifiedSource
  /** Supabase = task_id; Sheets = taskId de la tarea dueña de la planilla. */
  taskId: string
  /**
   * Clave de iniciativa para la detección: Supabase = schema_id crudo (null
   * = legacy, extiende cobertura sin emitir); Sheets = `sheets:{taskId}`.
   */
  initiativeKey: string | null
  /** Supabase = initiative_name; Sheets = título de la tarea. */
  initiativeName: string | null
  durationSeconds: number
  attemptNumber: number
}

/** Entregas Supabase → intervalos unificados (dedupe + inicio derivado). */
export function supabaseRowsToUnified<T extends DeliveryLike>(rows: T[]): UnifiedInterval[] {
  const out: UnifiedInterval[] = []
  for (const row of dedupeDeliveries(rows)) {
    const interval = toInterval(row.submitted_at, row.duration_seconds)
    if (!interval) continue
    out.push({
      startMs: interval.startMs,
      endMs: interval.endMs,
      source: "supabase",
      taskId: row.task_id,
      initiativeKey: row.schema_id ?? null,
      initiativeName: row.initiative_name ?? null,
      durationSeconds: row.duration_seconds,
      attemptNumber: row.attempt_number,
    })
  }
  return out
}

/** Ventanas de UNA tarea de planilla → intervalos unificados (las inválidas se saltan). */
export function sheetWindowsToUnified(
  taskId: string,
  taskTitle: string | null | undefined,
  windows: TaskWindow[],
): UnifiedInterval[] {
  const out: UnifiedInterval[] = []
  const key = sheetInitiativeKey(taskId)
  const name = taskTitle ?? null
  for (const window of windows) {
    const range = parseSheetRangeMs(window.start, window.end)
    if (!range) continue
    out.push({
      startMs: range.startMs,
      endMs: range.endMs,
      source: "sheets",
      taskId,
      initiativeKey: key,
      initiativeName: name,
      durationSeconds: Math.max(0, Math.round((range.endMs - range.startMs) / 1000)),
      attemptNumber: 1,
    })
  }
  return out
}

export type UnifiedDayInput = {
  /** Entregas Supabase crudas del miembro+día (cualquier iniciativa). */
  supabaseRows?: DeliveryLike[]
  /** Ventanas de planilla del miembro+día, UNA entrada por tarea. */
  sheetTasks?: Array<{ taskId: string; taskTitle?: string | null; windows: TaskWindow[] }>
}

/**
 * Timeline unificada de UN miembro en UN día sobre AMBAS fuentes: mergea,
 * ordena, detecta switches (las 4 direcciones) y parte por almuerzo + breaks
 * con la misma matemática que buildDayTimeline. Diferencias deliberadas:
 * - gaps con coveredBySwitch llevan coveringSource + coverFromName/coverToName
 *   (tooltip "Cambio de iniciativa A→B" del render).
 * - totals.gapSeconds EXCLUYE los cubiertos (no suman a baches); el resto va
 *   a totals.coveredGapSeconds. Invariante: sum(gaps.seconds) = gapSeconds +
 *   coveredGapSeconds; activePct se calcula sobre gapSeconds.
 * - intervals llevan source/taskTitle para el render.
 */
export function buildUnifiedDayTimeline(input: UnifiedDayInput): DayTimeline {
  const empty: DayTimeline = {
    intervals: [],
    gaps: [],
    lunchWindows: [],
    breakWindows: [],
    coverage: null,
    totals: { workSeconds: 0, gapSeconds: 0, activePct: 100, coveredGapSeconds: 0 },
    switches: [],
  }
  const items: UnifiedInterval[] = [
    ...supabaseRowsToUnified(input.supabaseRows ?? []),
    ...(input.sheetTasks ?? []).flatMap((task) => sheetWindowsToUnified(task.taskId, task.taskTitle, task.windows)),
  ]
  if (items.length === 0) return empty
  items.sort((a, b) => a.startMs - b.startMs)

  const switches = detectInitiativeSwitches(
    items.map((item) => ({
      startMs: item.startMs,
      endMs: item.endMs,
      schemaId: item.initiativeKey,
      initiativeName: item.initiativeName,
    })),
  )

  const intervals: DayTimelineInterval[] = items.map((item) => ({
    taskId: item.taskId,
    startIso: new Date(item.startMs).toISOString(),
    endIso: new Date(item.endMs).toISOString(),
    durationSeconds: item.durationSeconds,
    attemptNumber: item.attemptNumber,
    schemaId: item.initiativeKey,
    initiativeName: item.initiativeName,
    source: item.source,
    taskTitle: item.source === "sheets" ? item.initiativeName : null,
  }))

  const gaps: DayTimelineGap[] = []
  const lunchWindows: DayTimelineLunchWindow[] = []
  const breakWindows: DayTimelineBreakWindow[] = []
  let cursor = items[0].endMs
  // Misma condición que detectInitiativeSwitches, pero sobre claves
  // unificadas: el cruce de fuentes siempre difiere → siempre es switch.
  let cursorKey: string | null = items[0].initiativeKey
  let cursorName: string | null = items[0].initiativeName
  let cursorSource: UnifiedSource = items[0].source
  for (let i = 1; i < items.length; i++) {
    const next = items[i]
    const rawGapSeconds = (next.startMs - cursor) / 1000
    const coveredBySwitch =
      rawGapSeconds > 0 && next.initiativeKey !== null && cursorKey !== null && next.initiativeKey !== cursorKey
    if (rawGapSeconds > 0) {
      const { pieces, lunch, breaks } = splitGapByWindows(cursor, next.startMs)
      if (lunch) lunchWindows.push(lunch)
      breakWindows.push(...breaks)
      for (const piece of pieces) {
        gaps.push({
          fromIso: new Date(piece.startMs).toISOString(),
          toIso: new Date(piece.endMs).toISOString(),
          seconds: piece.seconds,
          minutes: Math.round(piece.seconds / 60),
          severity: getDayTimelineSeverity(piece.seconds),
          coveredBySwitch,
          coveringSource: coveredBySwitch ? (cursorSource !== next.source ? "cross" : next.source) : null,
          coverFromName: coveredBySwitch ? cursorName : null,
          coverToName: coveredBySwitch ? next.initiativeName : null,
        })
      }
    }
    // La iniciativa actual sigue la cobertura que se extiende (igual que
    // detectInitiativeSwitches y buildDayTimeline): los anidados no cambian.
    const extended = next.endMs > cursor
    cursor = Math.max(cursor, next.endMs)
    if (extended && next.initiativeKey !== null) {
      cursorKey = next.initiativeKey
      cursorName = next.initiativeName
      cursorSource = next.source
    }
  }

  let minStart = items[0].startMs
  let maxEnd = items[0].endMs
  for (const item of items) {
    if (item.startMs < minStart) minStart = item.startMs
    if (item.endMs > maxEnd) maxEnd = item.endMs
  }

  const workSeconds = intervals.reduce((sum, interval) => sum + interval.durationSeconds, 0)
  const coveredGapSeconds = gaps
    .filter((gap) => gap.coveredBySwitch)
    .reduce((sum, gap) => sum + gap.seconds, 0)
  const gapSeconds = gaps.reduce((sum, gap) => sum + gap.seconds, 0) - coveredGapSeconds
  const total = workSeconds + gapSeconds

  return {
    intervals,
    gaps,
    lunchWindows,
    breakWindows,
    coverage: { startIso: new Date(minStart).toISOString(), endIso: new Date(maxEnd).toISOString() },
    totals: {
      workSeconds,
      gapSeconds,
      activePct: total === 0 ? 100 : Math.round((workSeconds / total) * 100),
      coveredGapSeconds,
    },
    switches,
  }
}

// -- Lista única de iniciativas (merge Sheets + Supabase por nombre) ----------
// La usan /seguimiento y /pm/seguimiento para las pills: Sheets primero (con
// sus actions), Supabase después; mismo nombre normalizado en ambas → UNA
// entrada Sheets que captura el schema_id (una sola pill, sin duplicados).
const INITIATIVE_NAME_DIACRITICS_RE = new RegExp("[\\u0300-\\u036f]", "g")

/**
 * Normaliza para matcheo/búsqueda de iniciativas: minúsculas, sin tildes
 * (NFD + rango de diacríticos por code points), espacios colapsados.
 */
export function normalizeInitiativeName(value: string): string {
  return value
    .normalize("NFD")
    .replace(INITIATIVE_NAME_DIACRITICS_RE, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
}

export type InitiativeNameRef = {
  source: "sheets" | "supabase"
  /** Índice en el array de entrada de su fuente (para recuperar el payload). */
  index: number
  /** Nombre display original (sin normalizar). */
  name: string
  sortMs: number
  /** Clave estable de la pill. */
  key: string
  /**
   * Supabase: schema_id propio. Sheets: schema_id del gemelo Supabase del
   * mismo nombre (null = solo Sheets).
   */
  schemaId: string | null
}

/**
 * Merge por nombre normalizado de las tareas Sheets con las iniciativas
 * Supabase registradas. Dos iniciativas DISTINTAS que normalizan igual
 * ("Módulo 6" vs "Modulo 6", o dos schemas con el mismo nombre) NO colapsan:
 * la segunda toma clave desambiguada por id y conserva su propia pill (sin
 * el guard, el `set` la pisaría y la iniciativa desaparecería de la lista).
 * Solo el par Sheets+Supabase del MISMO nombre mergea en una entrada Sheets.
 */
export function mergeInitiativeNames(
  sheets: Array<{ id: string; title: string; sortMs: number }>,
  supabase: Array<{ schemaId: string; name: string; sortMs: number }>,
): InitiativeNameRef[] {
  const byName = new Map<string, InitiativeNameRef>()
  // Sufijo por id (uuid): prácticamente imposible en un título real, así
  // que la clave desambiguada nunca colisiona con un nombre ajeno.
  const takeKey = (base: string, disambiguator: string): string =>
    byName.has(base) ? `${base}${disambiguator}` : base
  sheets.forEach((task, index) => {
    const normalized = normalizeInitiativeName(task.title)
    const key = takeKey(normalized, `sheets:${task.id}`)
    byName.set(key, {
      source: "sheets",
      index,
      name: task.title,
      sortMs: task.sortMs,
      key,
      schemaId: null,
    })
  })
  supabase.forEach((initiative, index) => {
    const normalized = normalizeInitiativeName(initiative.name)
    const existing = byName.get(normalized)
    if (existing && existing.source === "sheets") {
      existing.schemaId = initiative.schemaId
      return
    }
    const key = takeKey(normalized, `supabase:${initiative.schemaId}`)
    byName.set(key, {
      source: "supabase",
      index,
      name: initiative.name,
      sortMs: initiative.sortMs,
      key,
      schemaId: initiative.schemaId,
    })
  })
  return [...byName.values()]
}
