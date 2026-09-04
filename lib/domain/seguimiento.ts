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
 */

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
 * el comportamiento anterior por task_id solo.
 */
export function dedupeKey(row: DeliveryLike): string {
  return `${row.schema_id ?? ""}${row.task_id}`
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
 * Suma de baches con GRACIA DE ALMUERZO (misma lógica que iniciativas —
 * task-sheets LUNCH_GRACE 12:55–14:05 ART): el overlap de cada gap con la
 * ventana no es bache. Mismo waterfill que sumGaps; el almuerzo se resta
 * del gap bruto ANTES de sumar (y de avanzar el cursor se encarga el gap
 * bruto — el almuerzo es tiempo real transcurrido, solo no se penaliza).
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
    total += Math.max(0, (ordered[i].startMs - cursor) / 1000 - lunchOverlap)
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
  /** Initiative that produced the task (null = legacy/unlinked row). */
  schemaId: string | null
  /** Initiative display name (null = unknown). */
  initiativeName: string | null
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
   * siguió trabajando en otra iniciativa). Solo flag visual: NO cambia los
   * totales de gapSeconds.
   */
  coveredBySwitch: boolean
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
   * Cobertura DINÁMICA: [min inicio, max fin] de los intervalos. Los datos
   * traen cualquier horario (turnos, trasnoches) — nunca jornada hardcodeada.
   * Null sin entregas válidas.
   */
  coverage: { startIso: string; endIso: string } | null
  totals: { workSeconds: number; gapSeconds: number; activePct: number }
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
 * de almuerzo (12:55–14:05 ART, misma ventana que task-sheets.ts) se resta
 * del gap bruto: el tramo que cae en la ventana va a `lunchWindows` (no es
 * bache) y el resto queda como gap efectivo.
 */
export function buildDayTimeline<T extends DeliveryLike>(rows: T[]): DayTimeline {
  const empty: DayTimeline = {
    intervals: [],
    gaps: [],
    lunchWindows: [],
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
      // Ventana evaluada en hora ART del día (mismo cómputo que
      // effectiveGapSeconds de task-sheets: overlap = min(to, FIN) − max(from, INICIO)).
      const fromSec = msToArtDaySeconds(cursor)
      const toSec = msToArtDaySeconds(withMs[i].startMs)
      const dayMidnightMs = artDayUtcMidnightMs(cursor)
      const lunchOverlap = Math.max(0, Math.min(toSec, LUNCH_GRACE_END_SEC) - Math.max(fromSec, LUNCH_GRACE_START_SEC))
      if (lunchOverlap > 0) {
        const lunchStartSec = Math.max(fromSec, LUNCH_GRACE_START_SEC)
        const lunchEndSec = Math.min(toSec, LUNCH_GRACE_END_SEC)
        lunchWindows.push({
          fromIso: new Date(dayMidnightMs + lunchStartSec * 1000).toISOString(),
          toIso: new Date(dayMidnightMs + lunchEndSec * 1000).toISOString(),
          seconds: lunchOverlap,
        })
      }
      // El rango del gap se PARTE en tramos efectivos que excluyen la
      // ventana de almuerzo: un gap que la cruza (p.ej. 13:01→14:13) no se
      // dibuja como un bloque continuo de 72 min cuando solo 8 son bache —
      // el tramo que queda es [14:05→14:13]. El almuerzo nunca se pinta
      // como bache (fix visual del usuario).
      const pieces: Array<{ startSec: number; endSec: number }> = []
      if (fromSec < LUNCH_GRACE_START_SEC) {
        // Tramo antes de la ventana (incluye gaps que NO la tocan por la
        // izquierda: min(toSec, INICIO) = toSec → el gap completo).
        pieces.push({ startSec: fromSec, endSec: Math.min(toSec, LUNCH_GRACE_START_SEC) })
      }
      if (toSec > LUNCH_GRACE_END_SEC) {
        // Tramo después de la ventana (incluye gaps que NO la tocan por la
        // derecha: max(fromSec, FIN) = fromSec → el gap completo).
        pieces.push({ startSec: Math.max(fromSec, LUNCH_GRACE_END_SEC), endSec: toSec })
      }
      if (pieces.length === 0 && lunchOverlap === 0) {
        // Gap que cruza medianoche (edge raro): ninguno de los tramos aplica
        // y la ventana del día no se puede evaluar — se reporta sin partir.
        pieces.push({ startSec: fromSec, endSec: toSec })
      }
      for (const piece of pieces) {
        const pieceSeconds = Math.max(0, piece.endSec - piece.startSec)
        if (pieceSeconds <= 0) continue
        const pieceStartMs = dayMidnightMs + piece.startSec * 1000
        const pieceEndMs = dayMidnightMs + piece.endSec * 1000
        gaps.push({
          fromIso: new Date(pieceStartMs).toISOString(),
          toIso: new Date(pieceEndMs).toISOString(),
          seconds: pieceSeconds,
          minutes: Math.round(pieceSeconds / 60),
          severity: getDayTimelineSeverity(pieceSeconds),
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
    coverage: { startIso: new Date(minStart).toISOString(), endIso: new Date(maxEnd).toISOString() },
    totals: { workSeconds, gapSeconds, activePct: total === 0 ? 100 : Math.round((workSeconds / total) * 100) },
    switches,
  }
}
