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
import {
  BACHE_MIN_SECONDS,
  BREAK_WINDOWS_SEC,
  ENGINE_DAY_END_SEC,
  INTRA_OVERTIME_DEFAULT_TOLERANCE_SECONDS,
  breakReasonOfStartSec,
  netRangesAfterPausesSec,
  overlapMeetingMs,
  overlapWithBreaksSec,
  subtractBusyRanges,
  type ExcessGapRange,
  type ExcessPiece,
  type MeetingWindowMs,
  type PauseCutReason,
} from "./baches"
import { justifiedGapViewKey } from "./gap-justification-keys"
import { splitRangeByCoverage, type CoverageSplit } from "./coverage"

export type DeliveryLike = {
  task_id: string
  submitted_at: string
  duration_seconds: number
  attempt_number: number
  /** Initiative that produced the delivery (absent = legacy/unlinked row). */
  schema_id?: string | null
  /**
   * Username RPC crudo del operador (plataforma). Lo usa SOLO el colapso de
   * sesiones con mismo arranque (2026-10-15); ausente = la fila no colapsa.
   */
  rpc_username?: string | null
  /** Initiative display name from the catalog join (absent = unknown). */
  initiative_name?: string | null
  /**
   * Submits (ms epoch) de la sesión con el MISMO arranque: la plataforma mide
   * la duración de cada entrega desde el `captured_at` de la tarea, así que una
   * tarea batch (capturada una vez, entregada N veces) produce N filas con el
   * mismo `startMs`. `collapseSameStartSessions` deja UNA fila envolvente y
   * anota acá los submits del clúster para que el motor de baches sepa que la
   * sesión tuvo actividad interna. Ausente = fila normal (una sola entrega).
   */
  session_submits_ms?: readonly number[]
}

/** La RPC trae duration_seconds como STRING numérico — parseo en el borde. */
export function parseDurationSeconds(raw: string | number | null | undefined): number {
  if (typeof raw === "number") return Number.isFinite(raw) && raw >= 0 ? raw : 0
  if (typeof raw !== "string") return 0
  const parsed = Number(raw.trim())
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
}

/**
 * Single normalization source for the RPC username key (read path, aggregate
 * recompute and boot backfill). JS `trim().toLowerCase()` — deliberately NOT
 * SQL `lower(trim())`: SQLite `lower()` is ASCII-only, so `ÑANDÚ` would stay
 * uppercase there while this helper yields `ñandú`, splitting the key. Applied
 * to the raw `rpc_username`; callers must never re-normalize a stored key.
 */
export function normalizeDeliveryUsername(raw: string): string {
  return raw.trim().toLowerCase()
}

/**
 * Épsilon del colapso de sesiones con mismo arranque (2026-10-15): los pares
 * observados comparten el arranque dentro de ±1s; 2s deja margen de reloj sin
 * acercarse a arranques legítimos distintos (nunca a escala de segundos).
 */
export const SAME_START_SESSION_EPSILON_MS = 2_000

/**
 * Colapso de sesiones con el MISMO arranque derivado — artefacto de la
 * plataforma (2026-10-15, caso ext_reynoale / iniciativa 5c4394e4):
 * la RPC emite DOS (o más) entregas con task_id DISTINTO para la MISMA sesión
 * de trabajo: la duración de cada una se mide desde el mismo instante de
 * arranque S = submitted_at − duration_seconds (durB − durA = delta exacto de
 * submits). Sin colapso, cada tarea con net ≥10 min emite su propio self
 * ("En tarea") y la misma franja se penaliza dos veces (11 + 18 min sobre una
 * sesión real de ~17,6).
 *
 * Regla: filas de PLATAFORMA (schema_id no vacío, nunca `sheets:*`) del mismo
 * (schema_id, username normalizado) cuyos arranques quedan dentro de
 * ±SAME_START_SESSION_EPSILON_MS del mínimo del clúster son UNA sesión:
 * sobrevive la de mayor submitted_at (el "envelope" — su intervalo contiene a
 * las demás) y el resto se descarta. Filas sin schema (planilla/legacy) o sin
 * username quedan intactas; schemas distintos (rotación) NUNCA colapsan. Pura,
 * idempotente y estable: conserva el orden de entrada.
 */
export function collapseSameStartSessions<T extends DeliveryLike>(rows: T[]): T[] {
  if (rows.length < 2) return rows
  type Candidate = { index: number; startMs: number; submittedMs: number }
  const candidates = new Map<string, Candidate[]>()
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]
    const schema = typeof row.schema_id === "string" ? row.schema_id.trim() : ""
    const user = typeof row.rpc_username === "string" ? normalizeDeliveryUsername(row.rpc_username) : ""
    if (!schema || schema.startsWith(SHEETS_INITIATIVE_PREFIX) || !user) continue
    const submittedMs = new Date(row.submitted_at).getTime()
    const duration = Number(row.duration_seconds)
    if (!Number.isFinite(submittedMs) || !Number.isFinite(duration)) continue
    const key = `${schema}\u0000${user}`
    const candidate: Candidate = { index, startMs: submittedMs - Math.max(0, duration) * 1000, submittedMs }
    const list = candidates.get(key)
    if (list) list.push(candidate)
    else candidates.set(key, [candidate])
  }
  const dropped = new Set<number>()
  const keptSubmits = new Map<number, number[]>()
  for (const list of candidates.values()) {
    if (list.length < 2) continue
    const ordered = [...list].sort((a, b) => a.startMs - b.startMs)
    let anchorMs = ordered[0].startMs
    let cluster: Candidate[] = []
    const flush = (): void => {
      if (cluster.length > 1) {
        let keep = cluster[0]
        for (const item of cluster) {
          if (
            item.submittedMs > keep.submittedMs ||
            (item.submittedMs === keep.submittedMs &&
              rows[item.index].duration_seconds > rows[keep.index].duration_seconds)
          ) {
            keep = item
          }
        }
        for (const item of cluster) {
          if (item !== keep) dropped.add(item.index)
        }
        // La sesión batch conserva sus submits internos: el motor de baches los
        // necesita para no marcar "En tarea" un tramo con actividad real.
        const submits = [...new Set(cluster.map((item) => item.submittedMs))].sort(
          (a, b) => a - b,
        )
        keptSubmits.set(keep.index, submits)
      }
      cluster = []
    }
    for (const item of ordered) {
      if (cluster.length > 0 && item.startMs - anchorMs > SAME_START_SESSION_EPSILON_MS) flush()
      if (cluster.length === 0) anchorMs = item.startMs
      cluster.push(item)
    }
    flush()
  }
  if (dropped.size === 0 && keptSubmits.size === 0) return rows
  const out: T[] = []
  for (let index = 0; index < rows.length; index += 1) {
    if (dropped.has(index)) continue
    const submits = keptSubmits.get(index)
    if (!submits || submits.length < 2) {
      out.push(rows[index])
      continue
    }
    out.push(Object.assign({}, rows[index], { session_submits_ms: submits }) as T)
  }
  return out
}

/**
 * Colapso de la MISMA ventana VISIBLE (2026-11-20, caso Mayra Tabare): la
 * plataforma puede emitir dos task_id de la misma sesión con arranques que
 * difieren más que el épsilon de `collapseSameStartSessions` (±2 s) pero que
 * truncan al MISMO minuto de display. Sin este colapso la card del bache se
 * pinta DOS veces con la misma ventana y el total del día suma el mismo
 * tramo dos veces (header 7 h 50 cuando el hecho es 3 h 55).
 *
 * Regla: filas de plataforma del mismo (schema, usuario) con el MISMO minuto
 * de arranque y de fin (los que muestra la UI) son la misma sesión; sobrevive
 * la de mayor `submitted_at` (la envolvente). Filas sin schema/usuario o con
 * fechas ilegibles quedan intactas. Pura y estable: conserva el orden.
 */
export function collapseSameDisplayWindow<T extends DeliveryLike>(rows: T[]): T[] {
  if (rows.length < 2) return rows
  const keyOf = (row: T): string | null => {
    const schema = typeof row.schema_id === "string" ? row.schema_id.trim() : ""
    const user = typeof row.rpc_username === "string" ? normalizeDeliveryUsername(row.rpc_username) : ""
    const submittedMs = new Date(row.submitted_at).getTime()
    const duration = Number(row.duration_seconds)
    if (
      !schema ||
      schema.startsWith(SHEETS_INITIATIVE_PREFIX) ||
      !user ||
      !Number.isFinite(submittedMs) ||
      !Number.isFinite(duration)
    ) {
      return null
    }
    const startMin = Math.floor(msToArtDaySeconds(submittedMs - Math.max(0, duration) * 1000) / 60)
    const endMin = Math.floor(msToArtDaySeconds(submittedMs) / 60)
    return `${schema}\u0000${user}\u0000${startMin}\u0000${endMin}`
  }
  const seen = new Set<string>()
  let collides = false
  for (const row of rows) {
    const key = keyOf(row)
    if (key === null) continue
    if (seen.has(key)) {
      collides = true
      break
    }
    seen.add(key)
  }
  if (!collides) return rows
  // Colisión: un sobreviviente por clave visible (mayor submitted_at).
  const winner = new Map<string, { index: number; submittedMs: number }>()
  for (let index = 0; index < rows.length; index += 1) {
    const key = keyOf(rows[index])
    if (key === null) continue
    const submittedMs = new Date(rows[index].submitted_at).getTime()
    const current = winner.get(key)
    if (!current || submittedMs > current.submittedMs) winner.set(key, { index, submittedMs })
  }
  const out: T[] = []
  for (let index = 0; index < rows.length; index += 1) {
    const key = keyOf(rows[index])
    if (key !== null && winner.get(key)?.index !== index) continue
    out.push(rows[index])
  }
  return out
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
export function dedupeDeliveries<T extends DeliveryLike>(
  rows: T[],
  opts: { collapseSameStart?: boolean } = {},
): T[] {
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
  const winners = [...best.values()]
  // Los TOTALES (cantidad de tareas, promedios, sumas) necesitan una fila por
  // tarea real: una tarea batch capturada una vez y entregada N veces son N
  // tareas, no una sesión. El colapso de mismo arranque es solo para el motor
  // de baches, donde evita contar dos veces un self "En tarea".
  if (opts.collapseSameStart === false) return winners
  // Colapso del artefacto "mismo arranque" (2026-10-15): tras quedarnos con un
  // intento por (schema_id, task_id), la plataforma todavía puede traer DOS
  // task_id para la misma sesión (duraciones medidas desde el mismo arranque);
  // sin esto el self "En tarea" de esa franja se contaría dos veces.
  return collapseSameDisplayWindow(collapseSameStartSessions(winners))
}

export type TaskInterval = {
  startMs: number
  endMs: number
  /**
   * Submits internos de una sesión batch (ver `DeliveryLike.session_submits_ms`).
   * `buildNetGaps` los usa para no marcar "En tarea" una sesión con actividad.
   */
  sessionSubmitsMs?: readonly number[]
}

/**
 * Inicio derivado de una entrega: submitted_at − duration_seconds.
 *
 * Devuelve null si `submittedAt` no es una fecha válida O si el span derivado
 * cruza la medianoche ART (inicio y fin en días ART distintos). Una tarea
 * dejada abierta de un día para el otro acumula la noche en su duración, así
 * que el inicio derivado deja de ser confiable y el tramo entero NO es una
 * unidad de trabajo del día: sin este guard el span caía en `isSelfBache`
 * (net >= 10 min sobre el tramo absoluto del splitter cross-midnight) y el
 * aviso de Slack reportaba ~16 h de "bache" que en realidad eran la noche.
 * Mismo criterio de "los segundos-del-día no son comparables entre días" que
 * ya aplican `isIdleSpan`, `getLunchOverlapSeconds` y el guard del splitter.
 */
export function toInterval(
  submittedAt: string,
  durationSeconds: number,
  sessionSubmitsMs?: readonly number[],
): TaskInterval | null {
  const endMs = new Date(submittedAt).getTime()
  if (Number.isNaN(endMs)) return null
  const startMs = endMs - Math.max(0, durationSeconds) * 1000
  if (artDayUtcMidnightMs(startMs) !== artDayUtcMidnightMs(endMs)) return null
  const interval: TaskInterval = { startMs, endMs }
  if (sessionSubmitsMs && sessionSubmitsMs.length > 0) {
    interval.sessionSubmitsMs = sessionSubmitsMs
  }
  return interval
}

/**
 * Recorta un intervalo [startMs, endMs] al corte del motor (17:30 ART del día
 * del inicio): nada posterior a las 17:30 cuenta. `null` cuando el intervalo
 * arranca en/después del corte (no aporta nada al día).
 *
 * Se aplica ANTES de cualquier cuenta (inter, self, exceso, trabajo), así el
 * mismo día da lo mismo en todas las superficies. Idempotente.
 */
export function clipIntervalToEngineDayMs<T extends { startMs: number; endMs: number }>(
  interval: T,
): T | null {
  const fromSec = msToArtDaySeconds(interval.startMs)
  const toSec = msToArtDaySeconds(interval.endMs)
  if (!Number.isFinite(fromSec) || !Number.isFinite(toSec)) return null
  if (fromSec >= ENGINE_DAY_END_SEC) return null
  // Los intervalos de ancho CERO son marcas de submit válidas (el waterfill los
  // usa para cerrar un hueco): no se descartan.
  if (toSec <= fromSec) return interval
  if (toSec <= ENGINE_DAY_END_SEC) return interval
  const midnight = artDayUtcMidnightMs(interval.startMs)
  if (midnight === null) return interval
  return { ...interval, endMs: midnight + ENGINE_DAY_END_SEC * 1000 }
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
  /**
   * Bache canónico del día (seguimiento-baches-consistency C1/R1): la MISMA
   * capa compartida que `/members/baches` (`buildNetGaps` piso 10 min, huecos
   * cubiertos por otra iniciativa excluidos). Sin exceso: esa es la C1 nº 1.
   */
  baches: number
  /** Filas crudas − tareas distintas (intentos extra). */
  reintentos: number
  /** MAX submitted_at; null sin entregas. */
  ultima: string | null
  /**
   * Campos canónicos OPCIONALES (seguimiento-baches-consistency WU5, R1/R6):
   * los computa `buildDailyReport` con la capa compartida; el bucket "sin
   * vincular" y los callers legacy que solo agregan entregas crudas los dejan
   * ausentes (mismo objeto que antes). `dayTotalSeconds` = net canónico.
   */
  /** Exceso acumulado por período (post-tope 1 h, con cobertura). */
  excessSeconds?: number
  /** Aporte justificado de las ventanas de bache (minutes-aware). */
  justifiedSeconds?: number
  /** Exceso justificado (clamp O2 por bucket). */
  justifiedExcessSeconds?: number
  /** Total del día = bache + exceso − justificado (clamp ≥ 0) — C1 nº 2. */
  dayTotalSeconds?: number
  /** Ventanas de bache (el exceso nunca cambia el conteo, R6.3). */
  bacheCount?: number
  /** Ventanas totalmente justificadas. */
  justifiedCount?: number
  /** Ventanas justificadas parcialmente. */
  partialCount?: number
  /** Ventanas de bache pendientes (residuo ≥ piso). */
  netCount?: number
  /**
   * Conteos de macheo de entregas por resultado (planilla, rework-baches
   * 2026-09-24): `hard_match` / `soft_match` / `not_found` del día. Solo la
   * rama de planilla los setea (vienen de `task_daily_stats`, ya cargados en
   * `getTaskSheetView` — 0 queries nuevas); plataforma los deja ausentes (sus
   * entregas no se clasifican por resultado) y la UI los oculta.
   */
  hardMatch?: number
  softMatch?: number
  notFound?: number
}

/**
 * Agrega las entregas crudas de UN miembro en UN (art_date, schema_id):
 * deduce intentos, promedia, suma baches, cuenta reintentos.
 */
export function aggregateMemberDeliveries<T extends DeliveryLike>(
  rows: T[],
  busy?: ReadonlyArray<MeetingWindowMs> | null,
  /**
   * Tolerancia intra de la iniciativa (085, modelo planilla 2026-11-13): el
   * bache de una tarea es su remanente `net − M`. Ausente/0 = histórico.
   */
  intraToleranceSeconds?: number | null,
): MemberDayStats {
  if (rows.length === 0) {
    return { tareas: 0, promedio: null, baches: 0, reintentos: 0, ultima: null }
  }
  // Totales: una fila por tarea real (sin colapsar sesiones batch). El colapso
  // de mismo arranque se reserva para el motor de baches: acá cada entrega es
  // una tarea y el contador tiene que reflejarlo.
  const unique = dedupeDeliveries(rows, { collapseSameStart: false })
  const durations = unique.map((row) => row.duration_seconds)
  const promedio = durations.reduce((acc, d) => acc + d, 0) / durations.length
  const intervals: TaskInterval[] = []
  for (const row of dedupeDeliveries(rows)) {
    const interval = toInterval(row.submitted_at, row.duration_seconds, row.session_submits_ms)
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
    baches: buildNetGaps(intervals, {
      thresholdSeconds: BACHE_MIN_SECONDS,
      ...(intraToleranceSeconds && intraToleranceSeconds > 0 ? { intraToleranceSeconds } : null),
      ...(busy && busy.length > 0 ? { busy } : null),
    }).totalSeconds,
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

/**
 * Orden de LEADERBOARD: mayor cantidad de tareas primero (empate alfabético).
 * Es el inverso del orden canónico de `rankMembers` (atención/peor-primero) y
 * lo usa la vista de Shipping, que muestra a TODOS los usuarios de mayor a
 * menor en vez de a los que necesitan atención.
 */
export function sortRankedByTasksDesc<T extends { stats: { tareas: number; displayName?: string } }>(
  entries: readonly T[],
): T[] {
  return [...entries].sort((a, b) => {
    if (a.stats.tareas !== b.stats.tareas) return b.stats.tareas - a.stats.tareas
    return (a.stats.displayName ?? "").localeCompare(b.stats.displayName ?? "", "es")
  })
}

// -- Timeline del día por miembro (visual /seguimiento) -----------------------
// Solo presentación: la agregación (dedupe, waterfill, intervalos) es la misma
// ya verificada de arriba — acá se expone por segmento para dibujar la barra
// trabajo-vs-bache. El merge visual de trabajos < 2 min NO va en datos: lo
// hace el render (member-timeline.tsx), igual que task-sheet-detail.

/**
 * Umbrales de severidad de bache (mismos que task-sheet-detail): micro ≤ 5 min
 * (ruido), descanso ≤ 30 min, descanso largo > 30 min. La severidad es dato
 * (buckets del donut, cards); el PINTADO de la barra del timeline es
 * tolerancia-aware (`timelineGapPaint` en member-timeline.tsx: micro ≤
 * tolerancia → verde como trabajo, exceso → amarillo, bache ≥10 min →
 * naranja para todos — el rojo por severidad ya no se usa ahí).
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
  /**
   * Tarea-y-espera 2026-09-14: true = la tarea MISMA es bache (net >=600,
   * no-idle, no-sheets). El render la pinta con color bache (ámbar/rojo por
   * severidad del net), NO verde — decisión documentada: el verde queda solo
   * para trabajo real sub-threshold. Opcional para no romper mocks viejos
   * (ausente = trabajo).
   */
  isBache?: boolean
  /** true = idle-span (no es trabajo aunque su net sea chico; nunca verde). */
  isIdle?: boolean
  /** Net de la tarea (seconds sin almuerzo) para severidad del pintado. */
  netSeconds?: number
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
  /** Origen canónico (tarea-y-espera): "self" = tarea-propia, "gap" = espera. */
  kind?: "self" | "gap"
  /**
   * Transición A→B del gap inter (rotación 2026-09-14, solo kind=gap con
   * coveredBySwitch; informativa, no descuenta salvo la regla de covered en
   * unificada). La UI la etiqueta "Rotación: X → Y" (+ "vuelve a X" si
   * isRotation) y "Planilla → Supabase" si crossSource.
   */
  transition?: GapTransition
  /**
   * Atajos de lectura para la UI (espejo de `transition`, para no navegar el
   * objeto en el render). coverFromName/coverToName/coveringSource se
   * mantienen por compatibilidad (la unificada los sigue seteando).
   */
  fromInitiative?: string | null
  toInitiative?: string | null
  isRotation?: boolean
  crossSource?: boolean
  /**
   * Cortes UI anti-sesgo almuerzo (2026-09-14, SOLO render): piezas netas del self (ISO, misma
   * matemática que el split). El render pinta una barra por pieza + gris de
   * pausa en el medio; el tooltip de cada corte dice "neto, {motivo}
   * excluido". Ausente en gap (ya partidos) o self sin cruce.
   */
  pieces?: Array<{ fromIso: string; toIso: string; seconds: number; cuts?: PauseCutReason[] }>
  /**
   * Motivos de las pausas que cortaron el gap: copia de `pieces[0].cuts`
   * para el header ("corta en almuerzo"). Ausente sin cruce.
   */
  cuts?: PauseCutReason[]
  /**
   * Justificado (2026-09-15, pinta azul): true = el gap tiene justificación
   * activa con match exacto de ventana (misma view-key `fecha|desde|hasta`
   * HH:MM ART que el diálogo/badge). Pisa el color (ámbar/rojo/gris → azul)
   * pero conserva severidad y minutos en totales (el split pendiente/
   * justificado lo resuelve la UI). Ausente/false = pendiente.
   */
  justified?: boolean
  /**
   * Minutos justificados de ESTA ventana (spec partial-justify). Ausente =
   * legado booleano: los totales caen a ventana completa. Con el valor, el
   * header/footer descuentan solo lo justificado (25′ de 43′ → 25′, no 43′).
   */
  justifiedMinutes?: number | null
  /** Autor de la justificación (username, para el tooltip "por X · fecha"). */
  justifiedBy?: string | null
  /** Fecha de la justificación (YYYY-MM-DD, para el tooltip). */
  justifiedDate?: string | null
  /**
   * Iniciativas EXTERNAS que cubren este hueco (2026-09-16): la persona
   * trabajó ahí, así que el tramo NO es inactividad — se pinta neutro (nunca
   * rojo) con el badge del cambio de iniciativa. Nombres display deduplicados;
   * solo se setea cuando el caller pasó `externalWork` (sin la opción queda
   * ausente y todo es idéntico a siempre). Los gaps marcados NO suman a
   * `totals.gapSeconds` (van a `totals.coveredGapSeconds`).
   */
  coveredByInitiative?: string[]
  /**
   * Neto post-pausas/post-reuniones del hueco PADRE (Σ de sus tramos, espejo
   * de `NetGap.parentNetSeconds`). El header y los audits lo usan para el
   * gate por hueco del exceso (R4.3): un tramo sub-10-min de un padre con
   * neto ≥10 min no aporta exceso. Ausente = tramo sin padre (self o tramo
   * único: el gate usa los propios `seconds`, idéntico a siempre).
   */
  parentNetSeconds?: number
  /**
   * Bordes del hueco PADRE (`NetGap.gapGroupFromMs/ToMs`): los tramos que
   * salieron del MISMO hueco partido por pausas comparten estos bordes. Es la
   * identidad estable que usa el motor de pausas (`parentKey`) para contar el
   * hueco UNA vez y sumar el neto completo del padre al término bache.
   * Ausente en los tramos que no nacen de un hueco (self colapsado).
   */
  gapGroupFromMs?: number
  /** Borde final del hueco padre (ver `gapGroupFromMs`). */
  gapGroupToMs?: number
  /**
   * La tolerancia M ya fue restada de `seconds` (remanente intra `net − M` de
   * UNA fila de planilla, baches-overtime-in-tarea 2026-09-30): el motor de
   * pausas NO vuelve a aplicar el piso de tolerancia (`countCountedPauses`
   * clasifica con piso 0) — un remanente de 138 s con M=180 es un cortito
   * contado, no un micro ignorado. Mismo flag que el header de planilla
   * (`intraCountedPauseInputs.alreadyNetted`). El `seconds` del remanente ES el
   * bache/cortito; la cobertura y la justificación no cambian.
   */
  alreadyNetted?: boolean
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

/** Segundos desde medianoche ART de un instante (para ventanas en hora local). */
export function msToArtDaySeconds(ms: number): number {
  return (ms - artDayUtcMidnightMs(ms)) / 1000
}

export type DayTimelineLunchWindow = {
  fromIso: string
  toIso: string
  /** Segundos del tramo que cae en la ventana de almuerzo (12:55–14:05 ART). */
  seconds: number
}

/** Tramo gris de break fijo dentro de un gap (11:00–11:15 / 16:00–16:15 ART, sin gracia). */
export type DayTimelineBreakWindow = {
  fromIso: string
  toIso: string
  /** Segundos del tramo que cae en la ventana de break. */
  seconds: number
  /**
   * Motivo del corte (fix etiquetas 2026-09-14: break ≠ almuerzo).
   */
  reason?: PauseCutReason
}

/** Tramo neto del splitter con el motivo de las pausas que lo cortaron. */
export type SplitPiece = {
  startMs: number
  endMs: number
  seconds: number
  /** Motivos de TODAS las exclusiones del gap padre (misma lista en cada pieza). */
  cuts: PauseCutReason[]
}

/** Ventana excluida que cortó el gap, con su motivo (para etiquetas). */
export type SplitCut = {
  reason: PauseCutReason
  fromIso: string
  toIso: string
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
 *
 * Exportado como splitter canónico (baches-unificados 2026-09-14): todas las
 * vistas (timeline, overview Sheets/Supabase, PM, diálogo) parten por las
 * mismas ventanas lunch 12:55–14:05 + breaks 11:00–11:15/16:00–16:15 ART.
 * Incluye el guard de medianoche ART (gap que cruza de día → tramo absoluto).
 */
export function splitGapByWindows(
  cursorMs: number,
  nextStartMs: number,
): {
  pieces: SplitPiece[]
  lunch: DayTimelineLunchWindow | null
  breaks: DayTimelineBreakWindow[]
  /** Ventanas excluidas que cortaron el gap, en orden cronológico (para etiquetas). */
  cuts: SplitCut[]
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
    breaks.push({
      fromIso: isoSec(startSec),
      toIso: isoSec(endSec),
      seconds: endSec - startSec,
      reason: breakReasonOfStartSec(window.startSec),
    })
  }

  // Cortes con motivo (fix etiquetas): lunch + breaks que pisan el gap, en
  // orden cronológico. Cada pieza neta hereda TODOS los motivos del padre
  // (misma lista en cada pieza: el label "break 16:00–16:15 excluido" sale de
  // acá y nunca miente "almuerzo" cuando el corte fue un break).
  const cuts: SplitCut[] = []
  if (lunch) cuts.push({ reason: "lunch", fromIso: lunch.fromIso, toIso: lunch.toIso, seconds: lunch.seconds })
  for (const b of breaks) {
    cuts.push({ reason: b.reason ?? breakReasonOfStartSec(fromSec), fromIso: b.fromIso, toIso: b.toIso, seconds: b.seconds })
  }
  cuts.sort((a, b) => a.fromIso.localeCompare(b.fromIso))
  const cutReasons: PauseCutReason[] = cuts.map((c) => c.reason)

  // Exclusión total (almuerzo + breaks) recortada al gap: el complemento se
  // arma con el walk ÚNICO del dominio de baches (`netRangesAfterPausesSec`,
  // rework-baches T4.2) — el mismo que usa el modelo de exceso. Un solo lugar
  // para la matemática de pausas: el exceso y el splitter no pueden divergir.
  const ranges = netRangesAfterPausesSec(fromSec, toSec)

  if (ranges.length === 0 && lunch === null && breaks.length === 0) {
    // Gap que cruza medianoche ART (edge raro, turnos trasnoche): los
    // segundos-del-día no son comparables entre días (fromSec > toSec) y el
    // rango {fromSec, toSec} daría segundos negativos que el loop de abajo
    // descartaría — el hueco DESAPARECERÍA del timeline pero seguiría
    // contado en aggregateMemberDeliveries. Se reporta el tramo absoluto.
    const seconds = Math.max(0, (nextStartMs - cursorMs) / 1000)
    const pieces: SplitPiece[] = []
    if (seconds > 0) pieces.push({ startMs: cursorMs, endMs: nextStartMs, seconds, cuts: [] })
    return { pieces, lunch, breaks, cuts }
  }
  const pieces: SplitPiece[] = []
  for (const range of ranges) {
    const pieceSeconds = Math.max(0, range.endSec - range.startSec)
    if (pieceSeconds <= 0) continue
    pieces.push({
      startMs: dayMidnightMs + range.startSec * 1000,
      endMs: dayMidnightMs + range.endSec * 1000,
      seconds: pieceSeconds,
      cuts: [...cutReasons],
    })
  }
  return { pieces, lunch, breaks, cuts }
}

// ---------------------------------------------------------------------------
// Baches canónicos (baches-unificados 2026-09-14) — fuente única de verdad.
// ---------------------------------------------------------------------------

/** Intervalo ordenable para el builder canónico (key = iniciativa para switches). */
export type NetGapInput = {
  startMs: number
  endMs: number
  key?: string | null
  /**
   * Fuente del intervalo (rotación 2026-09-14): "sheets" = planilla,
   * "supabase" = plataforma. Opcional — sin ella se infiere del namespace
   * de la key (`sheets:*` = planilla, otra key no-nula = Supabase).
   */
  source?: string | null
  /** Nombre display de la iniciativa (para etiquetas "Rotación: X → Y"). */
  initiativeName?: string | null
  /**
   * Submits internos de una sesión batch (ver `TaskInterval`). El self "En
   * tarea" se suprime cuando la sesión tuvo actividad interna regular.
   */
  sessionSubmitsMs?: readonly number[]
  /**
   * Tolerancia intra-tarea de ESTE intervalo (085): pisa la opción global de
   * `buildNetGaps`. La usa la timeline unificada (varias iniciativas con M
   * distinta en el mismo día); el resto de los callers pasa un único valor.
   */
  intraToleranceSeconds?: number
}

/** Fuente canónica de un lado de una transición ("Planilla"/"Supabase"). */
export type GapTransitionSource = "sheets" | "supabase"

/**
 * Metadata de transición A→B de un gap inter (rotación 2026-09-14,
 * INFORMATIVA: no cambia counted/totales — solo la unificada excluye los
 * covered por su regla vigente). Los self y los interiores idle/intra nunca
 * la llevan (fromKey null).
 */
export type GapTransition = {
  /** Key de la iniciativa previa (cursor waterfill, trabajo real no-idle). */
  fromKey: string | null
  /** Key de la iniciativa siguiente. */
  toKey: string | null
  /** Nombre display previo (null = desconocido, la UI muestra "?"). */
  fromInitiative: string | null
  /** Nombre display siguiente. */
  toInitiative: string | null
  /** Fuente previa ("sheets"|"supabase", null si no se sabe). */
  fromSource: GapTransitionSource | null
  /** Fuente siguiente. */
  toSource: GapTransitionSource | null
  /**
   * true = la iniciativa destino YA apareció antes en el día (A→B→A:
   * vuelve a la anterior en la ventana del día). Se computa sobre el
   * historial de keys de trabajo del día (cualquier anterior, no solo la
   * inmediata).
   */
  isRotation: boolean
  /** true = el cambio cruza de fuente (planilla ↔ Supabase). */
  crossSource: boolean
}

/** Un bache neto ya partido por ventanas lunch/breaks. */
export type NetGap = {
  fromMs: number
  toMs: number
  seconds: number
  /** Segundos justificados (0 o seconds: match exacto por view-key). */
  justifiedSeconds: number
  /** true = hueco explicado por cambio de iniciativa (no suma en unificada). */
  coveredBySwitch: boolean
  /**
   * Origen del bache (tarea-y-espera 2026-09-14): "self" = la propia tarea
   * con net >=10 min (single entry colapsada, from/to = bounds de la tarea,
   * seconds = net sin lunch/breaks); "gap" = tramo efectivo inter-tarea o
   * interior idle/intra split. Los self nunca son coveredBySwitch.
   */
  kind: "self" | "gap"
  /**
   * Cortes UI anti-sesgo almuerzo (2026-09-14, SOLO render): piezas netas del
   * split lunch/breaks (copia de `splitGapByWindows`, misma matemática). Solo
   * se setea en kind=self (los gap ya viajan partidos como entradas). NO toca
   * counted/totales: seconds sigue siendo el net colapsado. El render pinta
   * UNA barra roja por pieza + gris de pausa en el medio (nunca una barra
   * continua cruzando 12:55–14:05 ni breaks). Cada pieza lleva `cuts` con los
   * motivos (fix etiquetas: break ≠ almuerzo).
   */
  pieces?: Array<{ fromMs: number; toMs: number; seconds: number; cuts: PauseCutReason[] }>
  /**
   * Motivos de las pausas que cortaron el self (copia de `pieces[0].cuts`,
   * para el header sin navegar piezas). Ausente sin cruce.
   */
  cuts?: PauseCutReason[]
  /**
   * Transición A→B del gap inter (rotación 2026-09-14, solo kind=gap con
   * coveredBySwitch). Ausente en self e interiores sin cambio de iniciativa.
   * Informativa: no descuenta (salvo la regla vigente de covered en unificada).
   */
  transition?: GapTransition
  /**
   * Hueco PADRE del tramo (rework-baches F6.5): los tramos que salieron del
   * MISMO `pushSplit` comparten estos dos bordes (ms UTC). Lo consume el modelo
   * de EXCESO de plataforma para aplicar el gate por hueco (R4.3): un hueco
   * cuyo neto post-pausas es bache (≥10 min) aporta 0 exceso aunque cada tramo
   * suyo sea sub-10-min. Ausente en los tramos que no nacen de un hueco (el
   * self colapsado), que siempre son bache.
   */
  gapGroupFromMs?: number
  /** Borde final del hueco padre (ver `gapGroupFromMs`). */
  gapGroupToMs?: number
  /**
   * Neto post-pausas/post-reuniones del hueco PADRE (Σ de sus tramos, misma
   * unidad que `seconds`). Lo consumen el header y los audits para aplicar el
   * gate por hueco del exceso (R4.3, misma regla que el canónico de
   * plataforma): un tramo sub-10-min de un padre con neto ≥10 min NO aporta
   * exceso (el padre ya cuenta como bache). Sin el campo el caller usa los
   * propios `seconds` (comportamiento histórico intacto).
   */
  parentNetSeconds?: number
  /**
   * `seconds` ya es el remanente `net − M` de una tarea (modelo intra de
   * plataforma, 2026-11-13): el motor de pausas no vuelve a aplicar el piso M
   * (`countCountedPauses` clasifica con piso 0). Mismo flag que las filas de
   * planilla (`DayTimelineGap.alreadyNetted`).
   */
  alreadyNetted?: boolean
  /**
   * Tramos REALMENTE no cubiertos del hueco (ms UTC), después del prorrateo de
   * cobertura externa. `seconds` ya los suma, pero el modelo de exceso necesita
   * los BORDES para armar sus `ranges` (antes usaba fromMs/toMs del tramo, que
   * incluye la parte cubierta y sobrecontaba el exceso). Ausente = sin
   * cobertura: el tramo entero es neto.
   */
  netRangesMs?: Array<{ fromMs: number; toMs: number; seconds: number }>
}

export type BuildNetGapsOptions = {
  /** Piso canónico 10 min (BACHE_MIN_SECONDS); filtra totals/display, raw intacto. */
  thresholdSeconds?: number
  /**
   * Piso para tarea-propia (default BACHE_MIN_SECONDS 600, NO sigue a
   * thresholdSeconds: la timeline pide threshold 0 para pintar micros pero
   * el self sigue a 10 min - sub-threshold sigue siendo trabajo verde).
   */
  selfThresholdSeconds?: number
  /**
   * Tolerancia intra-tarea (modelo de planilla, 2026-11-13): el remanente de
   * una tarea es `net − tolerancia`. `>= 600` → bache del remanente; `> 0` y
   * `< 600` → exceso intra; `<= 0` → trabajo normal. Solo aplica a "En tarea";
   * los huecos "Entre tareas" conservan su neto completo. Default 0 = sin
   * cambio (comportamiento histórico).
   */
  intraToleranceSeconds?: number
  /** Set de view-keys justificadas (buildJustifiedGapKeys); null = sin descuento. */
  justifiedKeys?: ReadonlySet<string> | null
  /** YYYY-MM-DD ART para la view-key (requerido si hay justifiedKeys). */
  date?: string | null
  /**
   * Reuniones de Google Calendar en ms UTC (exclusión total 2026-09-16,
   * tick 20min): se restan DESPUÉS de las pausas sobre cada pieza post-split
   * del splitter (nunca sobre el wall — anti doble-resta lunch∩meeting),
   * clamp ≥0. Pieza 100 % cubierta → se dropea (0, fuera de raw/counted y
   * de gapSeconds); parcial → neto reducido. Orden: lunch+breaks → meeting.
   * null/ausente = sin reuniones (comportamiento histórico intacto).
   */
  busy?: ReadonlyArray<MeetingWindowMs> | null
  /**
   * Horas de productividad declaradas (ms UTC, migración 124). Se restan junto
   * con `busy` como un solo bloque ocupado: un tramo declarado no es trabajo
   * efectivo, así que quita baches pero nunca suma neto. Si se solapa con una
   * reunión, el mismo segundo se resta UNA vez (unión de exclusiones).
   * null/ausente = sin horas de productividad (comportamiento intacto).
   */
  productivity?: ReadonlyArray<MeetingWindowMs> | null
  /**
   * Cobertura externa (trabajo de la MISMA persona en OTRAS iniciativas) en ms
   * UTC. Se resta PRORRATEADA por solape real: el tramo cubierto sale de
   * `seconds`/`pieces` y viaja en `coverageHits`; el remanente sigue siendo
   * bache. Los idle-spans se filtran con `activeExternalWork`. null/ausente =
   * sin cobertura (comportamiento histórico intacto).
   */
  coverage?: ReadonlyArray<ExternalWorkInterval> | null
}

/**
 * Tramo de un hueco cubierto por trabajo externo real (prorrateo 2026-10-20).
 * Viaja aparte del bache: no suma a los totales de inactividad.
 */
export type NetGapCoverageHit = {
  fromMs: number
  toMs: number
  seconds: number
  names: string[]
  /** Ventana padre (para coalescer el display sin perder los tramos exactos). */
  groupFromMs?: number
  groupToMs?: number
}

export type BuildNetGapsResult = {
  /**
   * TODOS los efectivos: self-baches (>=selfThreshold, single entry) + TODOS
   * los tramos de gaps/interiores (sin filtrar por umbral, micros incluidos
   * para el render). Sub-threshold tasks (<10 min net) no figuran.
   */
  raw: NetGap[]
  /** Solo >= thresholdSeconds (lo que ordena/totaliza; self siempre pasa). */
  counted: NetGap[]
  /** Suma de counted.seconds (crudo, incluye justificadas). */
  totalSeconds: number
  /** totalSeconds − justificadas (clamp ≥ 0, lo pendiente). */
  netSeconds: number
  /** Ventanas de almuerzo pisadas (ms UTC, para el render). */
  lunchWindows: Array<{ fromMs: number; toMs: number; seconds: number }>
  /**
   * Ventanas de break fijo pisadas (12:55–14:05 + 11:00–11:15/16:00–16:15).
   */
  breakWindows: Array<{ fromMs: number; toMs: number; seconds: number; reason?: PauseCutReason }>
  /**
   * Tramos de reunión restados (ms UTC, exclusión total 2026-09-16): lo que
   * se quitó del neto post-pausas por `busy`. Vacío sin busy o sin solape.
   * No son baches: no suman a ningún total (orden lunch+breaks → meeting).
   */
  meetingWindows: Array<{ fromMs: number; toMs: number; seconds: number }>
  /**
   * Tramos de horas de productividad restados (ms UTC, migración 124). Mismo
   * contrato que `meetingWindows`: no suman a ningún total y explican qué
   * segundos se quitaron del bache. Superponer con reunión no duplica.
   */
  productivityWindows: Array<{ fromMs: number; toMs: number; seconds: number }>
  /**
   * Tramos cubiertos por trabajo externo (prorrateo 2026-10-20): cada uno con
   * sus segundos reales y nombres display. No son baches; la UI los pinta como
   * "Cambios de iniciativa".
   */
  coverageHits: NetGapCoverageHit[]
  /**
   * Remanente intra-tarea cuando hay `intraToleranceSeconds` y no llega a
   * bache (`0 < net − M < 600`). Viaja ya neto (`alreadyNetted`), así el
   * acumulador de exceso no le vuelve a aplicar el piso de tolerancia.
   */
  intraExcess: ExcessGapRange[]
}

/** Duración mínima para ser idle-cover: 60 min fijos (sin tuning p95). */
export const IDLE_SPAN_MIN_SECONDS = 60 * 60

/**
 * true = span de trabajo aparente que en realidad es inactividad: dura
 * ≥60 min, cubre la ventana completa de almuerzo 12:55–14:05 ART del MISMO
 * día, y no tiene ningún otro intervalo con heartbeat interior (ningún otro
 * start/end estrictamente dentro). Sin DST (ART UTC−3 fijo).
 *
 * Caso canónico: Agustín 2026-09-14 bloque b848fdd8 12:19:44→14:48:30 ART —
 * tiling [submitted_at−duration, submitted_at] con gap 0 que debe emitir
 * baches lunch-split en vez de contar como trabajo.
 */
export function isIdleSpan(
  interval: Pick<NetGapInput, "startMs" | "endMs">,
  all: ReadonlyArray<Pick<NetGapInput, "startMs" | "endMs">>,
): boolean {
  const { startMs, endMs } = interval
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return false
  if ((endMs - startMs) / 1000 < IDLE_SPAN_MIN_SECONDS) return false
  const fromSec = msToArtDaySeconds(startMs)
  const toSec = msToArtDaySeconds(endMs)
  // Distinto día ART → segundos no comparables (guard medianoche).
  if (artDayUtcMidnightMs(startMs) !== artDayUtcMidnightMs(endMs)) return false
  if (fromSec > LUNCH_GRACE_START_SEC || toSec < LUNCH_GRACE_END_SEC) return false
  for (const other of all) {
    if (other === (interval as object)) continue
    if (other.startMs === startMs && other.endMs === endMs) continue
    const innerStart = other.startMs > startMs && other.startMs < endMs
    const innerEnd = other.endMs > startMs && other.endMs < endMs
    if (innerStart || innerEnd) return false
  }
  return true
}

/** Alias de cobertura (misma regla que isIdleSpan, para callers de timeline). */
export function isIdleCoverSpan(
  interval: Pick<NetGapInput, "startMs" | "endMs">,
  all: ReadonlyArray<Pick<NetGapInput, "startMs" | "endMs">>,
): boolean {
  return isIdleSpan(interval, all)
}

/**
 * Intra-tarea a 10 min (2026-09-14, gap intra + inter): un span Supabase
 * NO-idle, largo (>=600 s, anomalía — la tarea típica dura 1-4 min), aislado
 * (sin overlap estricto con ningún otro — tocarse en el borde OK) y que cruza
 * una exclusión lunch/break con piezas efectivas, emite su interior
 * lunch-split como baches netos. El threshold (>=600) lo aplica `counted`
 * después; acá solo se decide EMITIR al raw.
 *
 * Guards (cada uno con su porqué):
 * - Solo NO-idle (el idle ya emite por su vía; sin doble-vía).
 * - Duración >=600: las tareas cortas que pisan un break/lunch son trabajo
 *   normal (tests breaks/timeline con tareas de 60 s intactos).
 * - Aislado: evita duplicar con cobertura vecina u otros interiores.
 * - Sin namespace sheets: las ventanas de planilla son bloques de trabajo
 *   programado — su intra lo owns `buildGapDetails` (umbral 15 min), no el
 *   canónico (tests cross-fuente unificada intactos).
 * - Cruce CON piezas: sin cruce el split devolvería la propia duración como
 *   pieza única (bache fantasma — nunca); totalmente excluido (dentro de
 *   lunch/break) da 0 piezas (tampoco emite ni duplica ventanas).
 * Tradeoff documentado: el span sigue contando como trabajo en `workSeconds`
 * (solo los isIdleSpan se excluyen) — su interior suma como bache SIN
 * restarse del trabajo (doble-conteo parcial consciente, igual que el intra
 * Sheets aditivo; ver docs/architecture.md 2026-09-14). No se tocan las
 * ventanas lunch/break.
 */
export function shouldEmitIntraGap(
  interval: Pick<NetGapInput, "startMs" | "endMs" | "key" | "sessionSubmitsMs">,
  all: ReadonlyArray<Pick<NetGapInput, "startMs" | "endMs" | "key">>,
): boolean {
  const { startMs, endMs } = interval
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return false
  if ((endMs - startMs) / 1000 < BACHE_MIN_SECONDS) return false
  if (typeof interval.key === "string" && interval.key.startsWith(SHEETS_INITIATIVE_PREFIX)) return false
  if (isIdleSpan(interval, all)) return false // el idle ya emite por su vía
  if (hasSplitSession(interval)) return false
  for (const other of all) {
    if (other === (interval as object)) continue
    if (other.startMs === startMs && other.endMs === endMs) continue
    if (other.startMs < endMs && startMs < other.endMs) return false
  }
  const { pieces, lunch, breaks } = splitGapByWindows(startMs, endMs)
  return pieces.length > 0 && (lunch !== null || breaks.length > 0)
}

/** ms UTC → "HH:MM" ART (para view-keys de justificación). */
function artMsToHHMM(ms: number): string {
  const sec = Math.floor(msToArtDaySeconds(ms))
  const h = Math.floor(sec / 3600) % 24
  const m = Math.floor((sec % 3600) / 60)
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`
}

/**
 * Overlap con la ventana prioritaria de almuerzo (12:55–14:05 ART).
 *
 * Prioridad almuerzo (2026-09-14): el almuerzo se computa PRIMERO vía la
 * misma fórmula que `splitGapByWindows` y se resta del wall ANTES del
 * threshold — nunca cuenta como bache ni en self (`netTaskSeconds`) ni en
 * gaps (`buildNetGaps`/`pushSplit`). La UI lo usa para reportar los minutos
 * exactos excluidos ("X min no contados"). Sin doble-conteo con breaks: las
 * ventanas lunch y breaks no se solapan (11:00–11:15 / 16:00–16:15), y el
 * walk de exclusiones de `splitGapByWindows` avanza por complemento ordenado
 * (mismo segundos nunca restados dos veces). Midnight-cross ART → 0 (los
 * segundos-del-día no son comparables entre días, igual que el splitter).
 */
export function getLunchOverlapSeconds(startMs: number, endMs: number): number {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return 0
  if (artDayUtcMidnightMs(startMs) !== artDayUtcMidnightMs(endMs)) return 0
  const fromSec = msToArtDaySeconds(startMs)
  const toSec = msToArtDaySeconds(endMs)
  return Math.max(0, Math.min(toSec, LUNCH_GRACE_END_SEC) - Math.max(fromSec, LUNCH_GRACE_START_SEC))
}

/**
 * Overlap con los breaks oficiales (11:00–11:15 / 16:00–16:15 ART, SIN gracia).
 * Misma fórmula que `overlapWithBreaksSec` pero sobre ms UTC (guard
 * medianoche ART como `getLunchOverlapSeconds`). Para el "Excluye break …"
 * del diálogo (el lunch ya lo cubre `getLunchOverlapSeconds`).
 */
export function getBreaksOverlapSeconds(startMs: number, endMs: number): number {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return 0
  if (artDayUtcMidnightMs(startMs) !== artDayUtcMidnightMs(endMs)) return 0
  return overlapWithBreaksSec(msToArtDaySeconds(startMs), msToArtDaySeconds(endMs))
}

/**
 * Motivos de las pausas que cortan [startMs, endMs] (fix etiquetas 2026-09-14):
 * ["lunch"] / ["break-afternoon"] / ["break-morning","lunch"] / [] sin cruce.
 * Misma matemática que `splitGapByWindows` (vía sus `cuts`), sin duplicar
 * números: el diálogo y los tests la usan para etiquetar sin reimplementar
 * el overlap. Midnight-cross → [] (igual que el splitter).
 */
export function getPauseCutReasons(startMs: number, endMs: number): PauseCutReason[] {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return []
  return splitGapByWindows(startMs, endMs).cuts.map((c) => c.reason)
}

/**
 * Net de UNA tarea (tarea-y-espera 2026-09-14): duración menos overlap
 * lunch/break vía splitGapByWindows (suma de pieces). Prioridad almuerzo:
 * el overlap lunch se computa PRIMERO dentro del splitter y se resta del
 * wall ANTES de comparar contra el piso de 600 s (ver
 * `getLunchOverlapSeconds` para el valor exacto excluido). Sin cruce =
 * duración cruda; totalmente dentro de lunch/break = 0; midnight-cross =
 * tramo absoluto. Puro, sin threshold (el caller compara contra 600).
 */
export function netTaskSeconds(startMs: number, endMs: number): number {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return 0
  const { pieces } = splitGapByWindows(startMs, endMs)
  return pieces.reduce((s, p) => s + p.seconds, 0)
}

/**
 * true = la tarea MISMA es bache (net >= piso, default 600). Excluye idle
 * (el idle emite por su vía lunch-split, no como self single-entry) y
 * ventanas sheets (su intra lo owns buildGapDetails). Overlaps con otras
 * tareas NO la descalifican: cada tarea larga cuenta por sí misma.
 */
/**
 * Una sesión batch (mismo arranque, 2+ submits) se parte en tramos entre
 * submits dentro de `buildNetGaps`. La envolvente nunca es un self "En tarea"
 * por sí sola: el bache, si existe, es uno de esos tramos.
 */
function hasSplitSession(interval: Pick<NetGapInput, "sessionSubmitsMs">): boolean {
  return (interval.sessionSubmitsMs?.length ?? 0) >= 2
}

export function isSelfBache(
  interval: Pick<NetGapInput, "startMs" | "endMs" | "key" | "sessionSubmitsMs">,
  all: ReadonlyArray<Pick<NetGapInput, "startMs" | "endMs" | "key">>,
  thresholdSeconds: number = BACHE_MIN_SECONDS,
  intraToleranceSeconds = 0,
): boolean {
  const { startMs, endMs } = interval
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return false
  if (typeof interval.key === "string" && interval.key.startsWith(SHEETS_INITIATIVE_PREFIX)) return false
  if (isIdleSpan(interval, all)) return false
  if (hasSplitSession(interval)) return false
  const net = netTaskSeconds(startMs, endMs)
  const effective = intraToleranceSeconds > 0 ? net - intraToleranceSeconds : net
  return effective >= thresholdSeconds
}

/**
 * Fuente de transición de una key de iniciativa: la fuente explícita manda;
 * sin ella, el namespace `sheets:*` = planilla y cualquier otra key no-nula
 * = Supabase (mismo criterio que sheetInitiativeKey / supabase:<id>).
 */
export function gapSourceOfKey(
  key: string | null | undefined,
  source?: string | null | undefined,
): GapTransitionSource | null {
  if (source === "sheets" || source === "supabase") return source
  if (typeof key === "string" && key.length > 0) {
    return key.startsWith(SHEETS_INITIATIVE_PREFIX) ? "sheets" : "supabase"
  }
  return null
}

/** "sheets" → "Planilla", "supabase" → "Supabase" (copy UI). */
export function gapSourceLabel(source: GapTransitionSource | null | undefined): string | null {
  if (source === "sheets") return "Planilla"
  if (source === "supabase") return "Supabase"
  return null
}

type GapTransitionLike = {
  coveredBySwitch?: boolean | null
  fromInitiative?: string | null
  toInitiative?: string | null
  fromKey?: string | null
  toKey?: string | null
  isRotation?: boolean | null
  transition?: GapTransition | null
  coverFromName?: string | null
  coverToName?: string | null
}

function gapTransitionOf(gap: GapTransitionLike): GapTransition | null {
  return gap.transition ?? null
}

/**
 * Etiqueta de rotación/cambio de iniciativa para gaps inter:
 * "Rotación: X → Y" (+ " · vuelve a X" si vuelve a una anterior del día).
 * null sin transición con ambos lados conocidos (nombres o keys). Los self
 * nunca la tienen (su transición es undefined).
 */
export function gapRotationLabel(gap: GapTransitionLike): string | null {
  const t = gapTransitionOf(gap)
  const from = t?.fromInitiative ?? gap.fromInitiative ?? gap.coverFromName ?? t?.fromKey ?? gap.fromKey ?? null
  const to = t?.toInitiative ?? gap.toInitiative ?? gap.coverToName ?? t?.toKey ?? gap.toKey ?? null
  const covered = gap.coveredBySwitch === true || t !== null
  if (!covered || !from || !to) return null
  const rotation = t?.isRotation ?? gap.isRotation ?? false
  return rotation ? `Rotación: ${from} → ${to} · vuelve a ${to}` : `Rotación: ${from} → ${to}`
}

/**
 * Etiqueta de cruce de fuente: "Planilla → Supabase" (o viceversa).
 * null sin cruce (mismo lado o lados desconocidos).
 */
export function gapCrossSourceLabel(gap: GapTransitionLike & {
  crossSource?: boolean | null
  fromSource?: GapTransitionSource | null
  toSource?: GapTransitionSource | null
  coveringSource?: string | null
}): string | null {
  const t = gapTransitionOf(gap)
  const cross = t?.crossSource ?? gap.crossSource ?? gap.coveringSource === "cross"
  if (!cross) return null
  const from = gapSourceLabel(t?.fromSource ?? gap.fromSource ?? null)
  const to = gapSourceLabel(t?.toSource ?? gap.toSource ?? null)
  if (!from || !to) return "Planilla ↔ Supabase"
  return `${from} → ${to}`
}

/**
 * Builder canónico de baches netos (tarea-y-espera 2026-09-14): waterfill
 * (cursor = máximo fin visto), split por ventanas lunch/breaks vía
 * splitGapByWindows, threshold que filtra totals/display (raw siempre
 * intacto) y descuento justificado (net = total − justificadas, clamp ≥ 0).
 *
 * Emite DOS clases (kind):
 * - self: cada tarea NO-idle con net >= selfThreshold (default 600) cuenta
 *   como bache ella misma (single entry colapsada from/to = bounds, seconds
 *   = net). Cubre/subume al intra: si la tarea es self, su interior NO se
 *   emite por separado (sin doble-vía self+intra).
 * - gap: tramos efectivos inter-tarea (waterfill) + interiores idle
 *   lunch-split + intra de NO-self (shouldEmitIntraGap, aislados que cruzan).
 * Idle-spans (isIdleSpan) NO son trabajo: su interior lunch-split se emite
 * como gaps y el cursor igual avanza por ellos para no duplicar con los
 * gaps inter-trabajo vecinos. coveredBySwitch por cambio de key (mismo
 * criterio que detectInitiativeSwitches; los self nunca son covered). Cada
 * gap inter con covered lleva `transition` (from/to + isRotation si el
 * destino ya apareció en el día + crossSource si cruza planilla↔Supabase):
 * SOLO informativa, no toca counted/totales.
 */
/**
 * Recorta las "envolventes" (2026-10-28).
 *
 * Una fila de plataforma que el agente dejó abierta mientras hacía otras —o a
 * la que le actualizaron el cierre más tarde— llega con un span que CONTIENE a
 * otras tareas del mismo usuario/día. Ese span no es un bloque de trabajo
 * continuo: es un contenedor. Si se deja entero, `buildNetGaps` le emite un
 * self-bache sobre todo su rango y tapa trabajo real (caso carla.boari
 * 2026-10-28: 11:48→14:01 con 30 tareas adentro → "1 h 7 min En tarea" falso).
 *
 * Regla: a cada intervalo que contiene ESTRICTAMENTE a otro se le restan los
 * tramos cubiertos por los contenidos; lo que sobra son los pedazos realmente
 * no cubiertos, con la MISMA metadata del original (key/nombre/source) para no
 * romper switches ni cobertura.
 *
 * La UNIÓN se preserva exacta: sólo se re-particiona. Un hueco que ya existía
 * entre tareas no aparece ni desaparece; lo que cambia es la atribución por
 * tarea (y por lo tanto los self-baches). Los duplicados exactos no se recortan
 * entre sí. Idempotente.
 */
export function trimEnvelopeIntervals<T extends { startMs: number; endMs: number }>(
  items: readonly T[],
): T[] {
  if (items.length < 2) return [...items]
  const sorted = [...items].sort((a, b) => a.startMs - b.startMs || b.endMs - a.endMs)
  const out: T[] = []
  for (let i = 0; i < sorted.length; i += 1) {
    const outer = sorted[i]
    const inner: T[] = []
    for (let k = i + 1; k < sorted.length && sorted[k].startMs < outer.endMs; k += 1) {
      const candidate = sorted[k]
      if (candidate.endMs > outer.endMs) continue
      if (candidate.startMs === outer.startMs && candidate.endMs === outer.endMs) continue
      inner.push(candidate)
    }
    if (inner.length === 0) {
      out.push(outer)
      continue
    }
    let cursor = outer.startMs
    for (const child of inner) {
      if (child.startMs > cursor) out.push({ ...outer, startMs: cursor, endMs: child.startMs })
      if (child.endMs > cursor) cursor = child.endMs
    }
    if (cursor < outer.endMs) out.push({ ...outer, startMs: cursor, endMs: outer.endMs })
  }
  return out.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
}

/**
 * Una sesión batch (mismo arranque, N submits) se evalúa por los tramos entre
 * submits, no por su envolvente. Sin esto, un silencio largo (el almuerzo es el
 * caso típico) marca como bache toda la franja posterior aunque adentro haya
 * entregas cada pocos minutos. Los tramos son disjuntos y cubren exactamente la
 * misma envolvente, así que la cobertura del día no cambia.
 */
function expandSessionPieces<
  T extends { startMs: number; endMs: number; sessionSubmitsMs?: readonly number[] },
>(items: readonly T[]): T[] {
  const out: T[] = []
  for (const item of items) {
    const checkpoints = item.sessionSubmitsMs
    if (!checkpoints || checkpoints.length < 2) {
      out.push(item)
      continue
    }
    const points = [item.startMs]
    for (const ms of checkpoints) {
      if (Number.isFinite(ms) && ms > item.startMs && ms < item.endMs) points.push(ms)
    }
    points.push(item.endMs)
    points.sort((a, b) => a - b)
    const unique = [...new Set(points)]
    for (let i = 1; i < unique.length; i += 1) {
      if (unique[i] > unique[i - 1]) {
        out.push({ ...item, startMs: unique[i - 1], endMs: unique[i], sessionSubmitsMs: undefined })
      }
    }
  }
  return out
}

function computeBuildNetGaps(
  sortedInput: ReadonlyArray<NetGapInput>,
  opts?: BuildNetGapsOptions,
): BuildNetGapsResult {
  const thresholdSeconds = opts?.thresholdSeconds ?? BACHE_MIN_SECONDS
  const selfThresholdSeconds = opts?.selfThresholdSeconds ?? BACHE_MIN_SECONDS
  const defaultIntraToleranceSeconds = Math.max(0, Number(opts?.intraToleranceSeconds) || 0)
  /**
   * Tolerancia intra del intervalo: la propia (timeline unificada con varias
   * iniciativas) o la global del builder. 0 = modelo histórico (tolerancia
   * solo como piso, sin resta).
   */
  const intraToleranceOf = (interval: Pick<NetGapInput, "intraToleranceSeconds">): number =>
    Math.max(0, Number(interval.intraToleranceSeconds ?? defaultIntraToleranceSeconds) || 0)
  const justifiedKeys = opts?.justifiedKeys ?? null
  const date = opts?.date ?? null
  const busy = opts?.busy ?? null
  const productivity = opts?.productivity ?? null
  // Unión de exclusiones (migración 124): reunión y tramo declarado pueden
  // solaparse, y el mismo segundo no se resta dos veces.
  const excludedBusy = productivity && productivity.length > 0
    ? [...(busy ?? []), ...productivity]
    : busy
  const empty: BuildNetGapsResult = {
    raw: [],
    counted: [],
    totalSeconds: 0,
    netSeconds: 0,
    lunchWindows: [],
    breakWindows: [],
    meetingWindows: [],
    productivityWindows: [],
    coverageHits: [],
    intraExcess: [],
  }
  if (sortedInput.length === 0) return empty
  // Corte duro de jornada (17:30 ART): todo lo posterior no cuenta. Se recorta
  // ACÁ, antes de inter/self/exceso, así ninguna superficie puede contar la
  // cola de una tarea dejada abierta (caso 17:03→21:00).
  const clippedInput = sortedInput
    .map((item) => clipIntervalToEngineDayMs(item))
    .filter((item): item is NetGapInput => item !== null)
  if (clippedInput.length === 0) return empty
  const externalCoverage = opts?.coverage && opts.coverage.length > 0
    ? activeExternalWork(opts.coverage, clippedInput)
    : []
  // Envolventes primero: una fila abierta mientras el agente hacía otras tareas
  // no es un bloque continuo (ver `trimEnvelopeIntervals`). La unión no cambia.
  const sorted = trimEnvelopeIntervals(expandSessionPieces(clippedInput)).sort(
    (a, b) => a.startMs - b.startMs,
  )
  const idle = new Set<number>()
  for (let i = 0; i < sorted.length; i++) {
    // Planilla: las ventanas son bloques de trabajo programado — el heurístico
    // de inactividad (diseñado para anomalías de Supabase, ej. Agustín
    // 2026-09-14) NO aplica. Sin este guard, una fila de ≥60 min que cubre el
    // almuerzo se volvía "transparente" y emitía baches lunch-split FANTASMA
    // que el canónico/buckets/stats no conocen (M6 2026-10-09: 14:05→14:15:41
    // = 641s, "los 10 minutos de más"). Mismo criterio que `shouldEmitIntraGap`
    // y `isSelfIdx` (namespace sheets).
    if (typeof sorted[i].key === "string" && (sorted[i].key as string).startsWith(SHEETS_INITIATIVE_PREFIX)) continue
    if (isIdleSpan(sorted[i], sorted)) idle.add(i)
  }
  const raw: NetGap[] = []
  const intraExcess: ExcessGapRange[] = []
  const lunchWindows: BuildNetGapsResult["lunchWindows"] = []
  const breakWindows: BuildNetGapsResult["breakWindows"] = []
  const meetingWindows: BuildNetGapsResult["meetingWindows"] = []
  const productivityWindows: BuildNetGapsResult["productivityWindows"] = []
  const trackMeeting = (fromMs: number, toMs: number, seconds: number): void => {
    if (seconds > 0 && toMs > fromMs) meetingWindows.push({ fromMs, toMs, seconds })
  }
  const trackProductivity = (fromMs: number, toMs: number, seconds: number): void => {
    if (seconds > 0 && toMs > fromMs) productivityWindows.push({ fromMs, toMs, seconds })
  }
  const pushWindows = (
    lunch: { fromIso: string; toIso: string; seconds: number } | null,
    breaks: Array<{ fromIso: string; toIso: string; seconds: number; reason?: PauseCutReason }>,
  ): void => {
    if (lunch) {
      lunchWindows.push({
        fromMs: new Date(lunch.fromIso).getTime(),
        toMs: new Date(lunch.toIso).getTime(),
        seconds: lunch.seconds,
      })
    }
    for (const b of breaks) {
      breakWindows.push({
        fromMs: new Date(b.fromIso).getTime(),
        toMs: new Date(b.toIso).getTime(),
        seconds: b.seconds,
        ...(b.reason ? { reason: b.reason } : null),
      })
    }
  }
  const coverageHits: NetGapCoverageHit[] = []
  /**
   * Registra los tramos EXACTOS cubiertos de una ventana padre. El caller de
   * display puede coalescerlos en un switch-envolvente; la cobertura (resta de
   * segundos) siempre usa los tramos exactos. `groupFromMs/ToMs` identifican la
   * ventana padre (para agrupar el display sin perder precisión).
   */
  const pushCoverageHits = (
    parts: ReadonlyArray<{ fromMs: number; toMs: number; seconds: number; names: string[] }>,
    groupFromMs: number,
    groupToMs: number,
  ): void => {
    for (const part of parts) {
      // Menos de 1 min de trabajo externo real no se lista como switch; los
      // segundos igual se restan del bache (el neto queda exacto).
      if (part.seconds < 60 || !(part.toMs > part.fromMs)) continue
      coverageHits.push({
        fromMs: part.fromMs,
        toMs: part.toMs,
        seconds: part.seconds,
        names: [...part.names],
        groupFromMs,
        groupToMs,
      })
    }
  }
  /**
   * Prorratea UNA pieza (ya post-lunch/breaks) por cobertura externa y
   * reuniones (2026-10-20). La suma de tramos no cubiertos + cubiertos es la
   * pieza menos reuniones: el bache conserva solo lo que nadie cubrió.
   */
  const proratePiece = (
    startMs: number,
    endMs: number,
  ): {
    uncovered: Array<{ fromMs: number; toMs: number; seconds: number }>
    covered: Array<{ fromMs: number; toMs: number; seconds: number; names: string[] }>
  } => {
    const busyOverlap = (from: number, to: number): number =>
      excludedBusy && excludedBusy.length > 0
        ? Math.min((to - from) / 1000, overlapMeetingMs(from, to, excludedBusy))
        : 0
    const split: Pick<CoverageSplit, "covered" | "uncovered"> = externalCoverage.length > 0
      ? splitRangeByCoverage(startMs, endMs, externalCoverage)
      : {
          covered: [],
          uncovered: [{ fromMs: startMs, toMs: endMs, seconds: (endMs - startMs) / 1000, names: [] }],
        }
    const uncovered = split.uncovered
      .map((part) => ({
        fromMs: part.fromMs,
        toMs: part.toMs,
        seconds: Math.max(0, part.seconds - busyOverlap(part.fromMs, part.toMs)),
      }))
      .filter((part) => part.seconds > 0)
    const covered = split.covered
      .map((part) => ({
        fromMs: part.fromMs,
        toMs: part.toMs,
        seconds: Math.max(0, part.seconds - busyOverlap(part.fromMs, part.toMs)),
        names: part.names,
      }))
      .filter((part) => part.seconds > 0)
    return { uncovered, covered }
  }
  const pushSplit = (
    fromMs: number,
    toMs: number,
    covered: boolean,
    transition?: GapTransition,
  ): void => {
    if (!(toMs > fromMs)) return
    const { pieces, lunch, breaks } = splitGapByWindows(fromMs, toMs)
    pushWindows(lunch, breaks)
    let parentNetSeconds = 0
    const prorated = pieces.map((piece) => {
      const busySec = busy && busy.length > 0 ? overlapMeetingMs(piece.startMs, piece.endMs, busy) : 0
      if (busySec > 0) trackMeeting(piece.startMs, piece.endMs, Math.min(piece.seconds, busySec))
      const productivitySec = productivity && productivity.length > 0
        ? overlapMeetingMs(piece.startMs, piece.endMs, productivity)
        : 0
      if (productivitySec > 0) {
        trackProductivity(piece.startMs, piece.endMs, Math.min(piece.seconds, productivitySec))
      }
      const split = proratePiece(piece.startMs, piece.endMs)
      parentNetSeconds += split.uncovered.reduce((sum, part) => sum + part.seconds, 0)
      return { piece, split }
    })
    // Justificado por ventana PADRE (la que ve el usuario y la que guarda la
    // justificación): un hueco partido por el almuerzo nunca matchearía por
    // tramo ("12:49|12:55" vs ventana "12:49|14:24"). El match por tramo se
    // conserva (ventanas exactas de tramo y de pieza), el de padre lo agrega.
    const parentKey =
      justifiedKeys && date ? justifiedGapViewKey(date, artMsToHHMM(fromMs), artMsToHHMM(toMs)) : null
    const parentJustified = parentKey !== null && justifiedKeys !== null && justifiedKeys.has(parentKey)
    for (const { piece, split } of prorated) {
      pushCoverageHits(split.covered, piece.startMs, piece.endMs)
      const pieceSeconds = split.uncovered.reduce((sum, part) => sum + part.seconds, 0)
      if (pieceSeconds <= 0) continue
      const pieceKey =
        justifiedKeys && date
          ? justifiedGapViewKey(date, artMsToHHMM(piece.startMs), artMsToHHMM(piece.endMs))
          : null
      let justifiedSeconds = 0
      if (justifiedKeys && date) {
        if ((pieceKey !== null && justifiedKeys.has(pieceKey)) || parentJustified) {
          justifiedSeconds = pieceSeconds
        }
      }
      raw.push({
        fromMs: piece.startMs,
        toMs: piece.endMs,
        seconds: pieceSeconds,
        justifiedSeconds,
        coveredBySwitch: covered,
        kind: "gap",
        // Bordes REALES de los tramos no cubiertos (post-prorrateo): el modelo
        // de exceso arma sus `ranges` con estos y no con el span completo, así
        // no sobrecuenta la parte cubierta por otra iniciativa.
        ...(split.uncovered.length > 0
          ? {
              netRangesMs: split.uncovered.map((part) => ({
                fromMs: part.fromMs,
                toMs: part.toMs,
                seconds: part.seconds,
              })),
            }
          : null),
        // Hueco padre (rework-baches F6.5): el gate por hueco del exceso de
        // plataforma agrupa por estos bordes (los tramos de un mismo gap).
        gapGroupFromMs: fromMs,
        gapGroupToMs: toMs,
        parentNetSeconds,
        // Transición A→B (rotación 2026-09-14, SOLO informativa): viaja por
        // pieza (el gap inter ya viaja partido) sin tocar counted/totales.
        ...(transition ? { transition } : null),
      })
    }
  }
  /**
   * Self-bache single-entry (tarea-y-espera): reporta lunch/breaks para el
   * gris del render pero colapsa el interior en UNA entrada neta (sin
   * doble-vía self+intra). from/to = bounds de la tarea, seconds = net NO
   * cubierto (prorrateo 2026-10-20); `pieces` = tramos no cubiertos para que
   * el render pinte una barra por pieza real.
   */
  /**
   * Tramos del remanente intra: los primeros `tolerance` segundos netos son
   * trabajo; el resto queda como cola. Mismo criterio que planilla
   * (`intraRemainderRanges`): trabajo al inicio, remanente al final, y los
   * rangos se calculan sobre el net REAL (post-almuerzo/breaks y post-reunión).
   */
  const intraRemainderPieces = (
    pieces: ReadonlyArray<{ fromMs: number; toMs: number; seconds: number }>,
    tolerance: number,
  ): ExcessPiece[] => {
    const busySec: Array<{ startSec: number; endSec: number }> = []
    for (const window of busy ?? []) {
      const fromSec = msToArtDaySeconds(window.fromMs)
      const toSec = msToArtDaySeconds(window.toMs)
      if (Number.isFinite(fromSec) && Number.isFinite(toSec) && toSec > fromSec) {
        busySec.push({ startSec: fromSec, endSec: toSec })
      }
    }
    const netRanges: ExcessPiece[] = []
    for (const piece of pieces) {
      const fromSec = msToArtDaySeconds(piece.fromMs)
      const toSec = msToArtDaySeconds(piece.toMs)
      if (!Number.isFinite(fromSec) || !Number.isFinite(toSec) || toSec <= fromSec) continue
      netRanges.push(...subtractBusyRanges(fromSec, toSec, busySec))
    }
    const totalNet = netRanges.reduce((sum, range) => sum + (range.toSec - range.fromSec), 0)
    if (totalNet <= tolerance) return []
    let workLeft = Math.max(0, tolerance)
    const out: ExcessPiece[] = []
    for (const range of netRanges) {
      const length = range.toSec - range.fromSec
      if (workLeft >= length) {
        workLeft -= length
        continue
      }
      const start = range.fromSec + workLeft
      workLeft = 0
      if (range.toSec > start) out.push({ fromSec: start, toSec: range.toSec })
    }
    return out
  }

  const pushSelf = (fromMs: number, toMs: number, tolerance: number): void => {
    if (!(toMs > fromMs)) return
    const { pieces, lunch, breaks, cuts } = splitGapByWindows(fromMs, toMs)
    pushWindows(lunch, breaks)
    const netPieces: Array<{ fromMs: number; toMs: number; seconds: number; cuts: PauseCutReason[] }> = []
    const coveredParts: Array<{ fromMs: number; toMs: number; seconds: number; names: string[] }> = []
    for (const piece of pieces) {
      const busySec = busy && busy.length > 0 ? overlapMeetingMs(piece.startMs, piece.endMs, busy) : 0
      if (busySec > 0) trackMeeting(piece.startMs, piece.endMs, Math.min(piece.seconds, busySec))
      const productivitySec = productivity && productivity.length > 0
        ? overlapMeetingMs(piece.startMs, piece.endMs, productivity)
        : 0
      if (productivitySec > 0) {
        trackProductivity(piece.startMs, piece.endMs, Math.min(piece.seconds, productivitySec))
      }
      const split = proratePiece(piece.startMs, piece.endMs)
      coveredParts.push(...split.covered)
      for (const part of split.uncovered) {
        netPieces.push({ fromMs: part.fromMs, toMs: part.toMs, seconds: part.seconds, cuts: [...piece.cuts] })
      }
    }
    pushCoverageHits(coveredParts, fromMs, toMs)
    const net = netPieces.reduce((sum, piece) => sum + piece.seconds, 0)
    const selfSeconds = tolerance > 0 ? Math.max(0, net - tolerance) : net
    let justifiedSeconds = 0
    if (justifiedKeys && date) {
      const key = justifiedGapViewKey(date, artMsToHHMM(fromMs), artMsToHHMM(toMs))
      if (justifiedKeys.has(key)) justifiedSeconds = selfSeconds
    }
    // Modelo intra (planilla, 2026-11-13): lo que queda tras restar M es el
    // bache/cortito; si no llega al piso de 10 min viaja como exceso del
    // remanente. Los primeros M segundos son trabajo (no generan gap).
    if (tolerance > 0) {
      if (selfSeconds <= 0) return
      if (selfSeconds < selfThresholdSeconds) {
        const ranges = intraRemainderPieces(netPieces, tolerance)
        if (ranges.length > 0) {
          intraExcess.push({
            fromSec: msToArtDaySeconds(fromMs),
            toSec: msToArtDaySeconds(toMs),
            netSeconds: selfSeconds,
            ranges,
            alreadyNetted: true,
          })
        }
        // También viaja al stream crudo para la timeline (el card muestra el
        // remanente sobre el span de la tarea, igual que planilla). `counted`
        // lo excluye por el piso de 10 min.
        raw.push({
          fromMs,
          toMs,
          seconds: selfSeconds,
          justifiedSeconds,
          coveredBySwitch: false,
          kind: "self",
          pieces: netPieces,
          alreadyNetted: true,
          ...(cuts.length > 0 ? { cuts: [...cuts.map((c) => c.reason)] } : null),
        })
        return
      }
    } else if (net < selfThresholdSeconds) {
      return
    }
    const cutReasons = cuts.map((c) => c.reason)
    raw.push({
      fromMs,
      toMs,
      seconds: selfSeconds,
      justifiedSeconds,
      coveredBySwitch: false,
      kind: "self",
      pieces: netPieces,
      ...(tolerance > 0 ? { alreadyNetted: true } : null),
      ...(cutReasons.length > 0 ? { cuts: [...cutReasons] } : null),
    })
  }
  const isSelfIdx = (i: number): boolean => {
    if (idle.has(i)) return false
    const tolerance = intraToleranceOf(sorted[i])
    const net = netTaskSeconds(sorted[i].startMs, sorted[i].endMs)
    const effective = tolerance > 0 ? net - tolerance : net
    return effective > 0 &&
      (tolerance > 0 || effective >= selfThresholdSeconds) &&
      !isIdleSpan(sorted[i], sorted) &&
      !hasSplitSession(sorted[i]) &&
      !(typeof sorted[i].key === "string" && (sorted[i].key as string).startsWith(SHEETS_INITIATIVE_PREFIX))
  }

  // Interior/self del primer intervalo (sin gap previo): idle → split,
  // self → single-entry, si no self → intra-candidato legacy.
  if (idle.has(0)) pushSplit(sorted[0].startMs, sorted[0].endMs, false)
  else if (isSelfIdx(0)) pushSelf(sorted[0].startMs, sorted[0].endMs, intraToleranceOf(sorted[0]))
  else if (intraToleranceOf(sorted[0]) === 0 && shouldEmitIntraGap(sorted[0], sorted)) pushSplit(sorted[0].startMs, sorted[0].endMs, false)

  let cursor = sorted[0].endMs
  let cursorKey: string | null = sorted[0].key ?? null
  // Si el primero es idle, su key NO contamina el switch (no es trabajo).
  if (idle.has(0)) cursorKey = null
  // Historial de iniciativas de trabajo del día (rotación 2026-09-14):
  // keys distintas consecutivas (solo trabajo real no-idle con key). Un gap
  // A→B es rotación si B ya apareció antes en el día (vuelve a la anterior).
  const nameByKey = new Map<string, string | null>()
  const sourceByKey = new Map<string, GapTransitionSource | null>()
  for (const item of sorted) {
    if (typeof item.key === "string" && item.key.length > 0) {
      if (!nameByKey.has(item.key)) nameByKey.set(item.key, item.initiativeName ?? null)
      else if (nameByKey.get(item.key) == null && item.initiativeName != null) {
        nameByKey.set(item.key, item.initiativeName)
      }
      if (!sourceByKey.has(item.key)) {
        sourceByKey.set(item.key, gapSourceOfKey(item.key, item.source))
      }
    }
  }
  const keyHistory: string[] = []
  if (cursorKey !== null) keyHistory.push(cursorKey)
  const transitionFor = (fromKey: string, toKey: string): GapTransition => {
    const fromSource = sourceByKey.get(fromKey) ?? gapSourceOfKey(fromKey)
    const toSource = sourceByKey.get(toKey) ?? gapSourceOfKey(toKey)
    return {
      fromKey,
      toKey,
      fromInitiative: nameByKey.get(fromKey) ?? fromKey,
      toInitiative: nameByKey.get(toKey) ?? toKey,
      fromSource,
      toSource,
      isRotation: keyHistory.includes(toKey),
      crossSource: fromSource !== null && toSource !== null
        ? fromSource !== toSource
        : false,
    }
  }
  for (let i = 1; i < sorted.length; i++) {
    const curr = sorted[i]
    const currKey: string | null = curr.key ?? null
    const rawGap = curr.startMs - cursor
    const covered = rawGap > 0 && currKey !== null && cursorKey !== null && currKey !== cursorKey
    if (rawGap > 0) pushSplit(cursor, curr.startMs, covered, covered && cursorKey !== null && currKey !== null ? transitionFor(cursorKey, currKey) : undefined)
    if (idle.has(i)) pushSplit(curr.startMs, curr.endMs, false)
    else if (isSelfIdx(i)) pushSelf(curr.startMs, curr.endMs, intraToleranceOf(curr))
    else if (intraToleranceOf(curr) === 0 && shouldEmitIntraGap(curr, sorted)) pushSplit(curr.startMs, curr.endMs, false)
    const extended = curr.endMs > cursor
    cursor = Math.max(cursor, curr.endMs)
    // Solo el trabajo real mueve la iniciativa actual (los idle no cambian
    // cursorKey: su iniciativa aparente no explica switches).
    if (extended && !idle.has(i) && currKey !== null) {
      cursorKey = currKey
      // Historial de rotación: solo cambios de iniciativa (distinta de la
      // última vista) — A,A,B colapsa a A,B para el "vuelve a la anterior".
      if (keyHistory[keyHistory.length - 1] !== currKey) keyHistory.push(currKey)
    }
    // Si el cursor venía de idle inicial (key null) y el actual es trabajo,
    // adopta su key para los siguientes gaps.
    if (cursorKey === null && !idle.has(i) && currKey !== null) {
      cursorKey = currKey
      if (keyHistory[keyHistory.length - 1] !== currKey) keyHistory.push(currKey)
    }
  }

  const counted = raw.filter((g) => g.seconds >= thresholdSeconds)
  const totalSeconds = counted.reduce((s, g) => s + g.seconds, 0)
  const justified = counted.reduce((s, g) => s + g.justifiedSeconds, 0)
  return {
    raw,
    counted,
    totalSeconds,
    netSeconds: Math.max(0, totalSeconds - justified),
    lunchWindows,
    breakWindows,
    meetingWindows,
    productivityWindows,
    coverageHits,
    intraExcess,
  }
}

const BUILD_NET_GAPS_CACHE_MAX = 200
const buildNetGapsCache = new Map<string, BuildNetGapsResult>()

function buildNetGapsCacheKey(
  sortedInput: ReadonlyArray<NetGapInput>,
  opts?: BuildNetGapsOptions,
): string {
  const intervals = [...sortedInput]
    .map((item) => `${item.startMs}:${item.endMs}:${item.key ?? ''}:${item.initiativeName ?? ''}:${item.intraToleranceSeconds ?? ''}:${item.source ?? ''}`)
    .sort()
    .join('|')
  const optsKey = [
    opts?.thresholdSeconds ?? '',
    opts?.selfThresholdSeconds ?? '',
    opts?.intraToleranceSeconds ?? '',
    opts?.date ?? '',
    opts?.justifiedKeys ? [...opts.justifiedKeys].sort().join(',') : '',
    opts?.coverage?.map((c) => `${c.startMs}-${c.endMs}`).join(',') ?? '',
    opts?.busy?.map((b) => `${b.fromMs}-${b.toMs}`).join(',') ?? '',
    opts?.productivity?.map((p) => `${p.fromMs}-${p.toMs}`).join(',') ?? '',
  ].join('|')
  return intervals + '||' + optsKey
}

export function buildNetGaps(
  sortedInput: ReadonlyArray<NetGapInput>,
  opts?: BuildNetGapsOptions,
): BuildNetGapsResult {
  const key = buildNetGapsCacheKey(sortedInput, opts)
  const cached = buildNetGapsCache.get(key)
  if (cached) return cached
  const result = computeBuildNetGaps(sortedInput, opts)
  if (buildNetGapsCache.size >= BUILD_NET_GAPS_CACHE_MAX) {
    const first = buildNetGapsCache.keys().next().value
    if (first !== undefined) buildNetGapsCache.delete(first)
  }
  buildNetGapsCache.set(key, result)
  return result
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
   * Tramos de los gaps que caen dentro de un break fijo (11:00–11:15 /
   * 16:00–16:15 ART, sin gracia). NO son baches: no suman a los totales.
   */
  breakWindows: DayTimelineBreakWindow[]
  /**
   * Tramos restados por reuniones (exclusión total 2026-09-16, tick 20min):
   * lo quitado del neto post-pausas por `busy`. NO son baches. Ausente sin
   * busy o sin solape (shape compatible hacia atrás).
   */
  meetingWindows?: Array<{ fromIso: string; toIso: string; seconds: number }>
  /**
   * Horas de productividad declaradas que solaparon huecos (migración 124).
   * Mismo contrato que `meetingWindows`: no suman a ningún total y explican qué
   * tiempo se dejó de contar como bache. Distinta categoría para el render.
   */
  productivityWindows?: Array<{ fromIso: string; toIso: string; seconds: number }>
  /**
   * Cobertura DINÁMICA: [min inicio, max fin] de los intervalos YA recortados al
   * corte del motor (17:30 ART, `ENGINE_DAY_END_SEC`). Los datos pueden traer
   * cualquier horario, pero el motor cierra siempre a las 17:30 (regla del
   * usuario 2026-11-20). Null sin entregas válidas.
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
    /**
     * Ratio LEGACY `trabajo / (trabajo + gapSeconds)`: suma TODOS los huecos
     * (micro bajo tolerancia incluidos) y no conoce el modelo de pausas, así que
     * no coincide con las "libres" del header. El header YA NO lo usa: muestra
     * `activePctOfPending(workSeconds, pendingCountedSeconds)` (baches.ts), que
     * excluye justificados y micro-huecos. Se conserva el campo por
     * compatibilidad de los builders/tests.
     */
    activePct: number
    /**
     * Suma de gaps cubiertos por otra iniciativa (cambio de iniciativa): la
     * setea la timeline unificada (coveredBySwitch) y `buildDayTimeline`
     * cuando recibe `externalWork` (`coveredByInitiative`). Esos segundos NO
     * están en `gapSeconds`. Invariante: sum(gaps.seconds) = gapSeconds +
     * coveredGapSeconds. Ausente cuando no hay tramos cubiertos.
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
 * Opciones de justificado para las timelines (2026-09-15, pinta azul):
 * el caller pasa la fecha ART + el set de view-keys `fecha|desde|hasta`
 * (buildJustifiedGapKeys) + meta opcional autor por key. El match es exacto
 * de ventana como el diálogo/badge (HH:MM ART vía artMsToHHMM, misma que
 * buildNetGaps usa para justifiedSeconds). Sin opts = pendientes intactos.
 */
export type TimelineJustifiedOptions = {
  /** YYYY-MM-DD ART del día (requerido si hay justifiedKeys). */
  date?: string | null
  /** Set de view-keys justificadas; null/ausente = sin justificados. */
  justifiedKeys?: ReadonlySet<string> | null
  /**
   * Minutos justificados por view-key (spec partial-justify): la MISMA clave
   * que `justifiedKeys`. Sin esto el header/footer solo ven el booleano y
   * cuentan la ventana ENTERA como justificada (25′ de 43′ aparecía como 43′).
   */
  justifiedMinutes?: ReadonlyMap<string, number> | null
  /** Autor por view-key (para el tooltip "por X · fecha"); ausente = sin autor. */
  justifiedMeta?: ReadonlyMap<string, { authorName: string | null }> | null
}

/**
 * Trabajo de la MISMA persona el mismo día en OTRA iniciativa (2026-09-16):
 * un hueco de la timeline per-iniciativa que pisa alguno de estos intervalos no
 * es inactividad (la persona estaba trabajando en otro lado).
 */
export type ExternalWorkInterval = {
  startMs: number
  endMs: number
  /** Nombre display de la iniciativa; null/"" = desconocida. */
  initiativeName: string | null
  /** Schema Supabase de origen (para excluir la propia iniciativa). */
  schemaId?: string | null
}

/** Nombre por defecto cuando la iniciativa externa no tiene nombre display. */
export const EXTERNAL_WORK_FALLBACK_LABEL = "otra iniciativa"

/**
 * Opciones de `buildDayTimeline`: las de justificado + la cobertura externa.
 * `buildUnifiedDayTimeline` usa solo las de justificado (ya mergea todas las
 * fuentes y cubre por switch con su propia regla).
 */
export type TimelineOptions = TimelineJustifiedOptions & {
  /**
   * Trabajo externo del día (otras iniciativas). OPCIONAL: con la opción
   * ausente (o sin solapes) el resultado es EXACTAMENTE el de siempre — mismos
   * gaps, mismas severidades, mismos totales.
   */
  externalWork?: ReadonlyArray<ExternalWorkInterval> | null
  /**
   * Reuniones del día en ms UTC (exclusión total 2026-09-16): se restan vía
   * `buildNetGaps` DESPUÉS del almuerzo (anti doble-resta), antes del flex.
   * Ausente = sin reuniones (comportamiento histórico intacto).
   */
  busy?: ReadonlyArray<MeetingWindowMs> | null
  /**
   * Horas de productividad declaradas (migración 124), en ms UTC. Mismo
   * tratamiento que `busy`: se restan del hueco, NO suman trabajo. Viajan
   * aparte para que el render las pinte como categoría propia y no como
   * reunión. Ausente = comportamiento histórico intacto.
   */
  productivity?: ReadonlyArray<MeetingWindowMs> | null
  /**
   * Tolerancia intra de la iniciativa (modelo planilla, 2026-11-13): el
   * remanente `net − M` viaja como gap/bache y los primeros M segundos de cada
   * tarea cuentan como trabajo. Solo aplica a initiativas de plataforma (una
   * por timeline); ausente/0 = comportamiento histórico.
   */
  intraToleranceSeconds?: number | null
}

/**
 * Nombres display de las iniciativas externas que pisan [fromMs, toMs].
 * Overlap estricto de interiores (misma semántica que `isCoveredByWindows`:
 * tocarse en el borde NO cubre) y SIN prorrateo: cualquier solape marca el
 * hueco entero. Deduplica por nombre preservando el orden de aparición.
 *
 * FUENTE ÚNICA de la cobertura externa para las timelines y el drill-down
 * (no duplicar esta regla).
 */
export function externalCoverNames(
  fromMs: number,
  toMs: number,
  externalWork: ReadonlyArray<ExternalWorkInterval>,
): string[] {
  const names: string[] = []
  for (const work of externalWork) {
    if (!(work.startMs < toMs && work.endMs > fromMs)) continue
    const label = work.initiativeName?.trim() ? work.initiativeName : EXTERNAL_WORK_FALLBACK_LABEL
    if (!names.includes(label)) names.push(label)
  }
  return names
}

/**
 * Medianoche ART (ms UTC) de un `YYYY-MM-DD`; null si no parsea. ART = UTC−3
 * fijo (Argentina no tiene DST): 00:00 ART == 03:00Z del mismo día.
 */
export function artDateMidnightMs(artDate: string): number | null {
  const parts = artDate.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!parts) return null
  return Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]), 3, 0, 0)
}

/**
 * Ventana display HH:MM de un rango ms (floor ART a minuto en ambos bordes, la
 * misma que `toArgTime` + `parseBacheDaySeconds` producen); null si el rango es
 * inválido, cruza la medianoche ART o no llega al minuto (tramo sub-minuto sin
 * ventana display).
 */
export function truncatedDisplayMsRange(fromMs: number, toMs: number): { fromMs: number; toMs: number } | null {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || !(toMs > fromMs)) return null
  if (artDayUtcMidnightMs(fromMs) !== artDayUtcMidnightMs(toMs)) return null
  const midnight = artDayUtcMidnightMs(fromMs)
  const fromMin = Math.floor(msToArtDaySeconds(fromMs) / 60) * 60
  const toMin = Math.floor(msToArtDaySeconds(toMs) / 60) * 60
  const startMs = midnight + fromMin * 1000
  const endMs = midnight + toMin * 1000
  if (!(endMs > startMs)) return null
  return { fromMs: startMs, toMs: endMs }
}

/**
 * Trabajo externo ACTIVO del día: descarta los idle-spans (inactividad probada
 * no cubre — `isIdleSpan` sobre el contexto del día con los intervalos propios
 * CRUDOS sin dedupe + el trabajo externo, igual que el diálogo y el overview).
 */
export function activeExternalWork(
  externalWork: ReadonlyArray<ExternalWorkInterval>,
  ownIntervals: ReadonlyArray<Pick<NetGapInput, "startMs" | "endMs">>,
): ExternalWorkInterval[] {
  if (externalWork.length === 0) return []
  const dayContext: Array<{ startMs: number; endMs: number }> = [
    ...ownIntervals.map(({ startMs, endMs }) => ({ startMs, endMs })),
    ...externalWork.map((work) => ({ startMs: work.startMs, endMs: work.endMs })),
  ]
  return externalWork.filter((work) => !isIdleSpan(work, dayContext))
}

/**
 * Cobertura UNION PRORRATEADA de un hueco (decisión usuario 2026-10-20,
 * supersede el "sin prorrateo" del fix Mailén 2026-09-28): parte el rango en
 * tramos cubiertos y no cubiertos con el solape REAL de interiores. Una sesión
 * de 15 min dentro de un bache de 92 min resta 15 min, no 92.
 *
 * FUENTE ÚNICA de la cobertura externa (no duplicar): la timeline
 * (`buildDayTimeline`), la lista del diálogo (`buildSingleModalGaps`), el
 * overview (`baches-overview`) y los stats del reporte la consumen.
 */
export function unionCoverage(
  fromMs: number,
  toMs: number,
  externalWork: ReadonlyArray<ExternalWorkInterval>,
  ownIntervals: ReadonlyArray<Pick<NetGapInput, "startMs" | "endMs">>,
): CoverageSplit {
  if (externalWork.length === 0) return splitRangeByCoverage(fromMs, toMs, [])
  const active = activeExternalWork(externalWork, ownIntervals)
  if (active.length === 0) return splitRangeByCoverage(fromMs, toMs, [])
  return splitRangeByCoverage(fromMs, toMs, active)
}

/**
 * Nombres display de la cobertura UNION. Wrapper de `unionCoverage` para los
 * callers que solo necesitan el porqué (badges/tooltips). Ya NO decide si el
 * hueco cae: la resta es prorrateada y vive en `unionCoverage`.
 */
export function unionCoverNames(
  fromMs: number,
  toMs: number,
  externalWork: ReadonlyArray<ExternalWorkInterval>,
  ownIntervals: ReadonlyArray<Pick<NetGapInput, "startMs" | "endMs">>,
): string[] {
  return unionCoverage(fromMs, toMs, externalWork, ownIntervals).names
}

/**
 * Construye la timeline del día de UN miembro desde sus entregas crudas: por
 * task gana el intento mayor (dedupeDeliveries), inicio = submitted_at −
 * duration (aritmética en ms, nunca strings) y baches canónicos tarea-y-espera
 * (self nets >=600 + gaps netos vía buildNetGaps raw, threshold 0 para el
 * render con micros). La gracia de almuerzo (12:55–14:05 ART) y los breaks
 * oficiales (11:00–11:15 / 16:00–16:15 ART, sin gracia) se restan del gap
 * bruto y del net de tarea: los tramos que caen en esas ventanas van a
 * `lunchWindows` / `breakWindows` (no son baches) y el resto queda como gap
 * efectivo o self-bache. Trabajo =
 * NO-idle y NO-self (el verde es solo sub-threshold; los self se pintan
 * ámbar/rojo por severidad del net).
 *
 * Cobertura externa (2026-09-16, decisión del usuario): con `externalWork`
 * (trabajo de la MISMA persona en OTRAS iniciativas ese día) los gaps que
 * pisan trabajo externo se marcan (`coveredByInitiative`) y NO suman a
 * `totals.gapSeconds` — van a `totals.coveredGapSeconds`. Sin la opción el
 * resultado es EXACTAMENTE el de siempre.
 */
/**
 * Minutos justificados y autor de un gap de timeline. La ventana PADRE manda
 * cuando el gap es un tramo partido por pausas (misma identidad que usa el
 * motor): `justifiedKeys` ya hacía ese fallback; los minutos tienen que
 * seguirlo o un parcial de la ventana padre se pierde en el header.
 */
function justifiedGapDetails(
  gap: { fromMs: number; toMs: number; gapGroupFromMs?: number; gapGroupToMs?: number },
  opts:
    | {
        date?: string | null
        justifiedMinutes?: ReadonlyMap<string, number> | null
        justifiedMeta?: ReadonlyMap<string, { authorName: string | null }> | null
      }
    | undefined,
): { meta: { authorName: string | null } | null; minutes: number | null } {
  if (!opts?.date) return { meta: null, minutes: null }
  const key = justifiedGapViewKey(opts.date, artMsToHHMM(gap.fromMs), artMsToHHMM(gap.toMs))
  const parentKey =
    gap.gapGroupFromMs !== undefined && gap.gapGroupToMs !== undefined
      ? justifiedGapViewKey(opts.date, artMsToHHMM(gap.gapGroupFromMs), artMsToHHMM(gap.gapGroupToMs))
      : null
  const at = <V>(map: ReadonlyMap<string, V> | null | undefined): V | null =>
    map?.get(key) ?? (parentKey !== null ? map?.get(parentKey) ?? null : null)
  return {
    meta: at(opts.justifiedMeta) ?? null,
    minutes: at(opts.justifiedMinutes) ?? null,
  }
}

export function buildDayTimeline<T extends DeliveryLike>(rows: T[], opts?: TimelineOptions): DayTimeline {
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

  const intraToleranceSeconds = Math.max(0, Number(opts?.intraToleranceSeconds) || 0)
  const unique = dedupeDeliveries(rows)
  const withMs: Array<{
    row: T
    startMs: number
    endMs: number
    sessionSubmitsMs?: readonly number[]
  }> = []
  for (const row of unique) {
    // Corte de jornada del motor (17:30 ART): la cola declarada después del
    // corte no es trabajo ni bache (tarea dejada abierta hasta las 21:00).
    const raw = toInterval(row.submitted_at, row.duration_seconds, row.session_submits_ms)
    if (!raw) continue
    const interval = clipIntervalToEngineDayMs(raw)
    if (!interval) continue
    withMs.push({
      row,
      startMs: interval.startMs,
      endMs: interval.endMs,
      ...(interval.sessionSubmitsMs ? { sessionSubmitsMs: interval.sessionSubmitsMs } : null),
    })
  }
  if (withMs.length === 0) return empty
  withMs.sort((a, b) => a.startMs - b.startMs)

  const allMs = withMs.map(({ startMs, endMs }) => ({ startMs, endMs }))
  const intervals: DayTimelineInterval[] = withMs.map(
    ({ row, startMs, endMs, sessionSubmitsMs }) => {
      const idle = isIdleSpan({ startMs, endMs }, allMs)
      const net = netTaskSeconds(startMs, endMs)
      // Con tolerancia intra la fila NO es un bache entero: los primeros M
      // segundos son trabajo y el remanente viaja como gap (modelo planilla).
      const self =
        intraToleranceSeconds === 0 &&
        isSelfBache(
          { startMs, endMs, key: row.schema_id ?? null, sessionSubmitsMs },
          allMs,
          BACHE_MIN_SECONDS,
        )
      return {
        taskId: row.task_id,
        startIso: new Date(startMs).toISOString(),
        endIso: new Date(endMs).toISOString(),
        // Duración EFECTIVA del motor (ya recortada al corte de las 17:30).
        durationSeconds: Math.max(0, Math.round((endMs - startMs) / 1000)),
        attemptNumber: row.attempt_number,
        schemaId: row.schema_id ?? null,
        initiativeName: row.initiative_name ?? null,
        isBache: self,
        isIdle: idle,
        netSeconds: net,
      }
    },
  )

  // Detección sobre intervalos reales (el merge < 2 min es solo visual).
  const switches = detectInitiativeSwitches(
    withMs.map(({ row, startMs, endMs }) => ({
      startMs,
      endMs,
      schemaId: row.schema_id ?? null,
      initiativeName: row.initiative_name ?? null,
    })),
  )

  // Canónico (tarea-y-espera): gaps vía buildNetGaps (waterfill + split +
  // self single-entry + idle-spans). threshold 0 = raw completo para el render
  // (micros incluidos + self >=600); coveredBySwitch sigue siendo solo flag
  // visual acá (NO toca los totales — ver buildUnifiedDayTimeline).
  const net = buildNetGaps(
    withMs.map(({ startMs, endMs, row, sessionSubmitsMs }) => ({
      startMs,
      endMs,
      key: row.schema_id ?? null,
      source: "supabase",
      initiativeName: row.initiative_name ?? null,
      ...(sessionSubmitsMs ? { sessionSubmitsMs } : null),
    })),
    {
      thresholdSeconds: 0,
      ...(intraToleranceSeconds > 0 ? { intraToleranceSeconds } : null),
      ...(opts?.justifiedKeys && opts?.date ? { justifiedKeys: opts.justifiedKeys, date: opts.date } : null),
      ...(opts?.busy && opts.busy.length > 0 ? { busy: opts.busy } : null),
      ...(opts?.productivity && opts.productivity.length > 0 ? { productivity: opts.productivity } : null),
      ...(opts?.externalWork && opts.externalWork.length > 0 ? { coverage: opts.externalWork } : null),
    },
  )
  const gaps: DayTimelineGap[] = net.raw.map((g) => {
    const justified = g.justifiedSeconds > 0
    const { meta, minutes: justifiedMinutes } = justifiedGapDetails(g, opts)
    return {
    fromIso: new Date(g.fromMs).toISOString(),
    toIso: new Date(g.toMs).toISOString(),
    seconds: g.seconds,
    minutes: Math.round(g.seconds / 60),
    severity: getDayTimelineSeverity(g.seconds),
    coveredBySwitch: g.coveredBySwitch,
    kind: g.kind,
    // Remanente intra ya neto (net − M): el motor de pausas no re-aplica el piso.
    ...(g.alreadyNetted === true ? { alreadyNetted: true } : null),
    // Gate R4.3 del exceso (header + audits): el neto del hueco padre viaja
    // por tramo para que el tramo sub-10-min de un padre bache no aporte.
    ...(g.parentNetSeconds !== undefined ? { parentNetSeconds: g.parentNetSeconds } : null),
    // Identidad del hueco padre (motor de pausas): los tramos del mismo hueco
    // la comparten, así el conteo cuenta el padre UNA vez.
    ...(g.gapGroupFromMs !== undefined ? { gapGroupFromMs: g.gapGroupFromMs } : null),
    ...(g.gapGroupToMs !== undefined ? { gapGroupToMs: g.gapGroupToMs } : null),
    // Transición A→B (rotación 2026-09-14, informativa): nombres para el
    // tooltip/cards "Rotación: X → Y" (+ "vuelve a X"). En la timeline simple
    // todo es Supabase (crossSource solo si alguna key viene namespaced
    // sheets:*); los totales NO cambian (flag solo visual acá).
    ...(g.transition
      ? {
          transition: g.transition,
          fromInitiative: g.transition.fromInitiative,
          toInitiative: g.transition.toInitiative,
          isRotation: g.transition.isRotation,
          crossSource: g.transition.crossSource,
          coverFromName: g.transition.fromInitiative,
          coverToName: g.transition.toInitiative,
          coveringSource: g.transition.crossSource
            ? ("cross" as const)
            : ("supabase" as const),
        }
      : null),
    // Cortes UI: solo self con split (gap ya viaja partido). Severidad por
    // pieza la resuelve el render (lookup por seconds de cada pieza). Cada
    // pieza lleva `cuts` (fix etiquetas: break ≠ almuerzo).
    ...(g.kind === "self" && g.pieces && g.pieces.length > 1
      ? {
          pieces: g.pieces.map((p) => ({
            fromIso: new Date(p.fromMs).toISOString(),
            toIso: new Date(p.toMs).toISOString(),
            seconds: p.seconds,
            cuts: [...p.cuts],
          })),
          ...(g.cuts && g.cuts.length > 0 ? { cuts: [...g.cuts] } : { cuts: [...(g.pieces[0]?.cuts ?? [])] }),
        }
      : null),
    // Justificado (2026-09-15): match exacto como el diálogo/badge; pisa el
    // color en la UI pero conserva severidad/minutos en totales.
    ...(justified
      ? {
          justified: true as const,
          ...(typeof justifiedMinutes === "number" ? { justifiedMinutes } : null),
          justifiedBy: meta?.authorName ?? null,
          justifiedDate: opts?.date ?? null,
        }
      : null),
    }
  })
  // Cobertura externa prorrateada (2026-10-20): cada tramo cubierto viaja como
  // un gap propio pintado "Cambio de iniciativa" (fuera de los totales de
  // inactividad). El hueco padre queda con sus segundos NO cubiertos.
  for (const hit of net.coverageHits) {
    gaps.push({
      fromIso: new Date(hit.fromMs).toISOString(),
      toIso: new Date(hit.toMs).toISOString(),
      seconds: hit.seconds,
      minutes: Math.round(hit.seconds / 60),
      severity: getDayTimelineSeverity(hit.seconds),
      coveredBySwitch: false,
      kind: "gap",
      coveredByInitiative: [...hit.names],
    })
  }
  gaps.sort((a, b) => a.fromIso.localeCompare(b.fromIso) || a.toIso.localeCompare(b.toIso))
  const lunchWindows: DayTimelineLunchWindow[] = net.lunchWindows.map((w) => ({
    fromIso: new Date(w.fromMs).toISOString(),
    toIso: new Date(w.toMs).toISOString(),
    seconds: w.seconds,
  }))
  const breakWindows: DayTimelineBreakWindow[] = net.breakWindows.map((w) => ({
    fromIso: new Date(w.fromMs).toISOString(),
    toIso: new Date(w.toMs).toISOString(),
    seconds: w.seconds,
    ...(w.reason ? { reason: w.reason } : null),
  }))
  // Reuniones restadas (exclusión total 2026-09-16): viajan para el render
  // gris/informativo; ausente sin busy o sin solape (shape compatible).
  const meetingWindows =
    net.meetingWindows.length > 0
      ? net.meetingWindows.map((w) => ({
          fromIso: new Date(w.fromMs).toISOString(),
          toIso: new Date(w.toMs).toISOString(),
          seconds: w.seconds,
        }))
      : undefined
  // Horas de productividad (124): categoría propia para el render, mismo
  // contrato que reuniones (no suman a ningún total). Se dibujan las ventanas
  // DECLARADAS, no solo las que taparon un hueco: el modo tiene que verse aunque
  // la persona haya estado trabajando todo el tramo.
  const productivityWindows =
    opts?.productivity && opts.productivity.length > 0
      ? [...opts.productivity]
          .sort((a, b) => a.fromMs - b.fromMs)
          .map((w) => ({
            fromIso: new Date(w.fromMs).toISOString(),
            toIso: new Date(w.toMs).toISOString(),
            seconds: Math.round((w.toMs - w.fromMs) / 1000),
          }))
      : undefined

  let minStart = withMs[0].startMs
  let maxEnd = withMs[0].endMs
  for (const item of withMs) {
    if (item.startMs < minStart) minStart = item.startMs
    if (item.endMs > maxEnd) maxEnd = item.endMs
  }

  // Trabajo real (tarea-y-espera): NO-idle y NO-self. Idle (caso Agustín
  // 12:19–14:48) y self-baches (>=10 min net) se excluyen de workSeconds; su
  // tiempo ya viaja como gaps netos arriba (sin doble-verde: el render pinta
  // esos intervalos en ámbar/rojo, no verde).
  let workSeconds = 0
  for (let i = 0; i < withMs.length; i++) {
    const item = withMs[i]
    if (intervals[i]?.isIdle === true) continue
    // Tolerancia intra (planilla): los primeros M segundos netos de la tarea
    // son trabajo y el remanente `net − M` ya viaja como gap. Sin tolerancia
    // se conserva la regla histórica (self-bache completa fuera del trabajo).
    if (intraToleranceSeconds > 0) {
      workSeconds += Math.min(netTaskSeconds(item.startMs, item.endMs), intraToleranceSeconds)
      continue
    }
    if (intervals[i]?.isBache === true) continue
    workSeconds += Math.max(0, (item.endMs - item.startMs) / 1000)
  }
  // Cambio de iniciativa (2026-09-16): los gaps cubiertos por trabajo en OTRA
  // iniciativa no son inactividad — salen de gapSeconds y se reportan aparte
  // (mismo bucket que la timeline unificada). Sin cobertura externa es 0 y el
  // shape de `totals` no cambia.
  const coveredGapSeconds = gaps.reduce(
    (sum, gap) => sum + ((gap.coveredByInitiative?.length ?? 0) > 0 ? gap.seconds : 0),
    0,
  )
  const gapSeconds = gaps.reduce((sum, gap) => sum + gap.seconds, 0) - coveredGapSeconds
  const total = workSeconds + gapSeconds

  return {
    intervals,
    gaps,
    lunchWindows,
    breakWindows,
    ...(meetingWindows ? { meetingWindows } : null),
    ...(productivityWindows ? { productivityWindows } : null),
    coverage: { startIso: new Date(minStart).toISOString(), endIso: new Date(maxEnd).toISOString() },
    totals: {
      workSeconds,
      gapSeconds,
      activePct: total === 0 ? 100 : Math.round((workSeconds / total) * 100),
      ...(coveredGapSeconds > 0 ? { coveredGapSeconds } : null),
    },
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

/** true = item de PLANILLA (`sheets:<taskId>`). */
function isSheetScaledItem(item: { initiativeKey?: string | null }): boolean {
  return typeof item.initiativeKey === "string" && item.initiativeKey.startsWith(SHEETS_INITIATIVE_PREFIX)
}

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
  /**
   * Trabajo efectivo del intervalo (segundos). Supabase = `durationSeconds`
   * crudo (el modelo de plataforma no tiene intra). Sheets = `min(net, M)`
   * (baches-overtime-in-tarea 2026-09-30): el trabajo dentro de una pausa no se
   * atribuye y el remanente `net − M` es el bache/cortito de la fila.
   */
  workSeconds: number
  /**
   * Remanente intra de planilla (`net - M`) a emitir como gap en el stream
   * canónico: `workSeconds + intraRemainderSeconds = net` (sin doble conteo ni
   * minutos faltantes). Ausente/0 = sin remanente (Supabase o fila `net <= M`).
   */
  intraRemainderSeconds?: number
  /**
   * Submits internos de una sesión batch (Supabase) - ver
   * `DeliveryLike.session_submits_ms`. Lo consume `buildNetGaps` para no marcar
   * "En tarea" una sesión con actividad interna.
   */
  sessionSubmitsMs?: readonly number[]
}

/** Entregas Supabase → intervalos unificados (dedupe + inicio derivado). */
export function supabaseRowsToUnified<T extends DeliveryLike>(rows: T[]): UnifiedInterval[] {
  const out: UnifiedInterval[] = []
  for (const row of dedupeDeliveries(rows)) {
    const interval = toInterval(row.submitted_at, row.duration_seconds, row.session_submits_ms)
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
      ...(interval.sessionSubmitsMs ? { sessionSubmitsMs: interval.sessionSubmitsMs } : null),
      // Plataforma no tiene intra: el intervalo ES el trabajo.
      workSeconds: row.duration_seconds,
    })
  }
  return out
}

/**
 * Ventanas de UNA tarea de planilla → intervalos unificados (las inválidas se
 * saltan). Modelo baches-overtime-in-tarea 2026-09-30: la fila aporta
 * `workSeconds = min(net, M)` y el remanente `net − M` viaja como
 * `intraRemainderSeconds` para emitirse como gap (trabajo + bache = net; el
 * span crudo no se pinta entero como trabajo). `maxToleranceSeconds` ausente →
 * M = 180 (M6).
 */
export function sheetWindowsToUnified(
  taskId: string,
  taskTitle: string | null | undefined,
  windows: TaskWindow[],
  maxToleranceSeconds?: number | null,
): UnifiedInterval[] {
  const out: UnifiedInterval[] = []
  const key = sheetInitiativeKey(taskId)
  const name = taskTitle ?? null
  const tolerance =
    Number.isFinite(maxToleranceSeconds as number) && (maxToleranceSeconds as number) > 0
      ? (maxToleranceSeconds as number)
      : INTRA_OVERTIME_DEFAULT_TOLERANCE_SECONDS
  for (const window of windows) {
    const range = parseSheetRangeMs(window.start, window.end)
    if (!range) continue
    const net = netTaskSeconds(range.startMs, range.endMs)
    const work = Math.min(net, tolerance)
    const remainder = Math.max(0, net - work)
    out.push({
      startMs: range.startMs,
      endMs: range.endMs,
      source: "sheets",
      taskId,
      initiativeKey: key,
      initiativeName: name,
      durationSeconds: Math.max(0, Math.round((range.endMs - range.startMs) / 1000)),
      attemptNumber: 1,
      workSeconds: Math.round(work),
      ...(remainder > 0 ? { intraRemainderSeconds: Math.round(remainder) } : null),
    })
  }
  return out
}

export type UnifiedDayInput = {
  /** Entregas Supabase crudas del miembro+día (cualquier iniciativa). */
  supabaseRows?: DeliveryLike[]
  /**
   * Ventanas de planilla del miembro+día, UNA entrada por tarea.
   * `maxToleranceSeconds` = M de la tarea (baches-overtime-in-tarea 2026-09-30):
   * la fila aporta `min(net, M)` de trabajo y su remanente viaja como gap.
   * Ausente → M = 180 (M6).
   */
  sheetTasks?: Array<{
    taskId: string
    taskTitle?: string | null
    windows: TaskWindow[]
    maxToleranceSeconds?: number | null
  }>
}

/**
 * Opciones de `buildUnifiedDayTimeline`: las de justificado + las reuniones de
 * Calendar del día (ms UTC). Paridad con `buildDayTimeline` (plataforma): las
 * reuniones se restan de los huecos vía `buildNetGaps` y del remanente intra de
 * las filas de planilla, y viajan en `meetingWindows` para el render gris.
 * Ausente = comportamiento histórico idéntico.
 */
export type UnifiedTimelineOptions = TimelineJustifiedOptions & {
  busy?: ReadonlyArray<MeetingWindowMs> | null
  /**
   * Trabajo de la persona en OTRAS iniciativas el día (cobertura cross-task,
   * paridad con `buildDayTimeline`): los huecos cubiertos viajan como
   * `coveredByInitiative` (gris, no bache). Ausente = sin cobertura.
   */
  externalWork?: ReadonlyArray<ExternalWorkInterval> | null
  /**
   * Tolerancia intra por iniciativa de plataforma (085: schema_id →
   * max_gap_tolerance_seconds). La unificada mezcla varias iniciativas el
   * mismo día y cada una resta su propio M; sin mapa = modelo histórico.
   * Las filas de planilla no la usan (su M viaja por tarea).
   */
  supabaseTolerances?: ReadonlyMap<string, number> | null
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
export function buildUnifiedDayTimeline(input: UnifiedDayInput, opts?: UnifiedTimelineOptions): DayTimeline {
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
    ...(input.sheetTasks ?? []).flatMap((task) =>
      sheetWindowsToUnified(task.taskId, task.taskTitle, task.windows, task.maxToleranceSeconds),
    ),
  ]
  if (items.length === 0) return empty
  items.sort((a, b) => a.startMs - b.startMs)
  const toleranceOfItem = (item: UnifiedInterval): number => {
    if (item.source !== "supabase" || !item.initiativeKey) return 0
    const value = opts?.supabaseTolerances?.get(item.initiativeKey)
    return Math.max(0, Number(value) || 0)
  }

  const switches = detectInitiativeSwitches(
    items.map((item) => ({
      startMs: item.startMs,
      endMs: item.endMs,
      schemaId: item.initiativeKey,
      initiativeName: item.initiativeName,
    })),
  )

  const intervals: DayTimelineInterval[] = items.map((item) => {
    // Planilla no aplica el heurístico de idle (mismo guard que `buildNetGaps`).
    const idle = isSheetScaledItem(item) ? false : isIdleSpan(item, items)
    const netSec = netTaskSeconds(item.startMs, item.endMs)
    // Con tolerancia intra (plataforma) la fila no es un bache entero: los
    // primeros M segundos son trabajo y el remanente viaja como gap.
    const tolerance = toleranceOfItem(item)
    const self =
      tolerance === 0 &&
      !idle &&
      netSec >= BACHE_MIN_SECONDS &&
      !(typeof item.initiativeKey === "string" && item.initiativeKey.startsWith(SHEETS_INITIATIVE_PREFIX))
    return {
      taskId: item.taskId,
      startIso: new Date(item.startMs).toISOString(),
      endIso: new Date(item.endMs).toISOString(),
      durationSeconds: item.durationSeconds,
      attemptNumber: item.attemptNumber,
      schemaId: item.initiativeKey,
      initiativeName: item.initiativeName,
      source: item.source,
      taskTitle: item.source === "sheets" ? item.initiativeName : null,
      isBache: self,
      isIdle: idle,
      netSeconds: netSec,
    }
  })

  // Canónico (tarea-y-espera): gaps vía buildNetGaps (waterfill + split +
  // self single-entry + idle-spans). threshold 0 = raw completo para el render.
  // coveredBySwitch se excluye de gapSeconds (diverge de buildDayTimeline).
  const net = buildNetGaps(
    items.map((item) => ({
      startMs: item.startMs,
      endMs: item.endMs,
      key: item.initiativeKey,
      source: item.source,
      initiativeName: item.initiativeName,
      ...(item.sessionSubmitsMs ? { sessionSubmitsMs: item.sessionSubmitsMs } : null),
      ...(toleranceOfItem(item) > 0 ? { intraToleranceSeconds: toleranceOfItem(item) } : null),
    })),
    {
      thresholdSeconds: 0,
      ...(opts?.busy && opts.busy.length > 0 ? { busy: opts.busy } : null),
      ...(opts?.justifiedKeys && opts?.date ? { justifiedKeys: opts.justifiedKeys, date: opts.date } : null),
      ...(opts?.externalWork && opts.externalWork.length > 0 ? { coverage: opts.externalWork } : null),
    },
  )
  // Metadata de cobertura cross-fuente para el tooltip A→B: se resuelve por
  // posición (prev trabajo → next trabajo) con la misma regla de cursor que
  // buildNetGaps (los idle no mueven la iniciativa actual).
  const idleIdx = new Set<number>()
  for (let i = 0; i < items.length; i++) {
    if (isSheetScaledItem(items[i])) continue
    if (isIdleSpan(items[i], items)) idleIdx.add(i)
  }
  const gaps: DayTimelineGap[] = net.raw.map((g) => {
    // Prev trabajo: último no-idle con endMs <= gap.fromMs (o el primero si
    // el gap es interior de un idle inicial).
    let prev: UnifiedInterval | null = null
    let next: UnifiedInterval | null = null
    for (let i = 0; i < items.length; i++) {
      if (idleIdx.has(i)) continue
      if (items[i].endMs <= g.fromMs) prev = items[i]
      if (items[i].startMs >= g.toMs && !next) next = items[i]
    }
    // Interior de idle: prev/next pueden faltar; el flag ya viene false.
    // La transición canónica (from/to/isRotation/crossSource) viaja en
    // g.transition; los nombres por posición solo rellenan cuando ella no
    // los trae (mismo cursor: los idle no mueven la iniciativa actual).
    let coveringSource: UnifiedSource | "cross" | null = null
    let coverFromName: string | null = null
    let coverToName: string | null = null
    if (g.coveredBySwitch && prev && next) {
      coveringSource = prev.source !== next.source ? "cross" : next.source
      coverFromName = prev.initiativeName
      coverToName = next.initiativeName
    }
    if (g.transition) {
      if (g.transition.crossSource) coveringSource = "cross"
      else if (coveringSource === null && g.transition.toSource !== null) {
        coveringSource = g.transition.toSource
      }
      if (coverFromName === null) coverFromName = g.transition.fromInitiative
      if (coverToName === null) coverToName = g.transition.toInitiative
    }
    // Cobertura cross-task PRORRATEADA (decisión usuario 2026-10-20): el
    // solape real viaja en `net.coverageHits` como tramos aparte; el hueco
    // conserva solo lo no cubierto.
    const justified = g.justifiedSeconds > 0
    const { meta, minutes: justifiedMinutes } = justifiedGapDetails(g, opts)
    return {
      fromIso: new Date(g.fromMs).toISOString(),
      toIso: new Date(g.toMs).toISOString(),
      seconds: g.seconds,
      minutes: Math.round(g.seconds / 60),
      severity: getDayTimelineSeverity(g.seconds),
      coveredBySwitch: g.coveredBySwitch,
      coveringSource,
      coverFromName,
      coverToName,
      kind: g.kind,
      // Remanente intra ya neto (net − M): el motor de pausas no re-aplica el piso.
      ...(g.alreadyNetted === true ? { alreadyNetted: true } : null),
      // Gate R4.3 del exceso (igual que buildDayTimeline).
      ...(g.parentNetSeconds !== undefined ? { parentNetSeconds: g.parentNetSeconds } : null),
      // Identidad del hueco padre (ver buildDayTimeline).
      ...(g.gapGroupFromMs !== undefined ? { gapGroupFromMs: g.gapGroupFromMs } : null),
      ...(g.gapGroupToMs !== undefined ? { gapGroupToMs: g.gapGroupToMs } : null),
      // Transición A→B (rotación/crossover, informativa): atajos para la UI.
      ...(g.transition
        ? {
            transition: g.transition,
            fromInitiative: g.transition.fromInitiative,
            toInitiative: g.transition.toInitiative,
            isRotation: g.transition.isRotation,
            crossSource: g.transition.crossSource,
          }
        : null),
      // Cortes UI (igual que buildDayTimeline): self partido por pieza neta.
      ...(g.kind === "self" && g.pieces && g.pieces.length > 1
        ? {
            pieces: g.pieces.map((p) => ({
              fromIso: new Date(p.fromMs).toISOString(),
              toIso: new Date(p.toMs).toISOString(),
              seconds: p.seconds,
              cuts: [...p.cuts],
            })),
            ...(g.cuts && g.cuts.length > 0 ? { cuts: [...g.cuts] } : { cuts: [...(g.pieces[0]?.cuts ?? [])] }),
          }
        : null),
      ...(justified
        ? {
            justified: true as const,
            ...(typeof justifiedMinutes === "number" ? { justifiedMinutes } : null),
            justifiedBy: meta?.authorName ?? null,
            justifiedDate: opts?.date ?? null,
          }
        : null),
    }
  })
  // Tramos cubiertos por trabajo externo (prorrateo 2026-10-20): viajan como
  // gaps "Cambio de iniciativa" propios, fuera de los totales de inactividad.
  for (const hit of net.coverageHits) {
    gaps.push({
      fromIso: new Date(hit.fromMs).toISOString(),
      toIso: new Date(hit.toMs).toISOString(),
      seconds: hit.seconds,
      minutes: Math.round(hit.seconds / 60),
      severity: getDayTimelineSeverity(hit.seconds),
      coveredBySwitch: false,
      coveredByInitiative: [...hit.names],
      kind: "gap",
    })
  }
  // Intra de planilla (baches-overtime-in-tarea 2026-09-30): el remanente
  // `net − M` de cada fila de planilla entra al stream canónico como gap
  // (`kind: "self"`, from/to = bounds de la fila, seconds = remanente). Así
  // trabajo + bache = net de la fila (sin doble conteo ni minutos faltantes) y
  // el "% activo" cierra con la timeline. En plataforma el intra ya viaja por
  // `buildNetGaps` (self/idle); acá solo se agrega el de las filas de planilla.
  const busy = opts?.busy ?? null
  const intraMeetingWindows: Array<{ fromMs: number; toMs: number; seconds: number }> = []
  for (const item of items) {
    const rawRemainder = item.intraRemainderSeconds ?? 0
    if (item.source !== "sheets" || rawRemainder <= 0) continue
    // Reunión de Calendar dentro de la fila (paridad con el modal,
    // `buildIntraBacheDetails`): no es trabajo ni bache. Se resta del remanente
    // y el tramo de la reunión viaja para el render gris.
    const meetingSec = busy && busy.length > 0 ? overlapMeetingMs(item.startMs, item.endMs, busy) / 1000 : 0
    if (busy && meetingSec > 0) {
      for (const b of busy) {
        const from = Math.max(item.startMs, b.fromMs)
        const to = Math.min(item.endMs, b.toMs)
        if (to > from) intraMeetingWindows.push({ fromMs: from, toMs: to, seconds: (to - from) / 1000 })
      }
    }
    const baseRemainder = Math.max(0, rawRemainder - meetingSec)
    if (baseRemainder <= 0) continue
    // Cobertura cross-task del INTRA PRORRATEADA (decisión usuario 2026-10-20):
    // el remanente `net − M` de una fila que la persona pasó en OTRA iniciativa
    // se reduce solo por el solape real; el tramo cubierto viaja como switch.
    const activeExternal =
      opts?.externalWork && opts.externalWork.length > 0
        ? activeExternalWork(opts.externalWork, items)
        : []
    const intraSplit = activeExternal.length > 0
      ? splitRangeByCoverage(item.startMs, item.endMs, activeExternal)
      : { covered: [] as Array<{ fromMs: number; toMs: number; seconds: number; names: string[] }> }
    const coveredSeconds = Math.min(
      baseRemainder,
      intraSplit.covered.reduce((sum, part) => sum + part.seconds, 0),
    )
    const remainder = Math.max(0, baseRemainder - coveredSeconds)
    for (const part of intraSplit.covered) {
      if (part.seconds < 60) continue
      gaps.push({
        fromIso: new Date(part.fromMs).toISOString(),
        toIso: new Date(part.toMs).toISOString(),
        seconds: part.seconds,
        minutes: Math.round(part.seconds / 60),
        severity: getDayTimelineSeverity(part.seconds),
        coveredBySwitch: false,
        coveredByInitiative: [...part.names],
        kind: "self",
        alreadyNetted: true,
      })
    }
    if (remainder <= 0) continue
    // Misma clave de anclaje que el resto de las ventanas
    // (`fecha|desde|hasta` HH:MM, `justifiedGapViewKey`): la justificación de
    // un intra se guarda sobre el SPAN de la fila, así que la vista tiene que
    // consultarla con esos bordes. Sin esto el gap intra NUNCA salía
    // justificado y el header/footer del modal (y el pintado azul) seguían
    // cobrando los minutos que el supervisor ya había justificado (auditoría
    // 2026-09-30).
    const viewKey =
      opts?.justifiedKeys && opts?.date
        ? justifiedGapViewKey(opts.date, artMsToHHMM(item.startMs), artMsToHHMM(item.endMs))
        : null
    const justified = viewKey !== null && opts?.justifiedKeys?.has(viewKey) === true
    const { meta, minutes: justifiedMinutes } = justifiedGapDetails(
      { fromMs: item.startMs, toMs: item.endMs },
      opts,
    )
    gaps.push({
      fromIso: new Date(item.startMs).toISOString(),
      toIso: new Date(item.endMs).toISOString(),
      seconds: remainder,
      minutes: Math.round(remainder / 60),
      severity: getDayTimelineSeverity(remainder),
      coveredBySwitch: false,
      kind: "self",
      // M ya restado: el motor de pausas clasifica el remanente con piso 0
      // (`countCountedPauses`), igual que el header de planilla.
      alreadyNetted: true,
      ...(justified
        ? {
            justified: true as const,
            ...(typeof justifiedMinutes === "number" ? { justifiedMinutes } : null),
            justifiedBy: meta?.authorName ?? null,
            justifiedDate: opts?.date ?? null,
          }
        : null),
    })
  }
  gaps.sort((a, b) => a.fromIso.localeCompare(b.fromIso) || a.toIso.localeCompare(b.toIso))
  const lunchWindows: DayTimelineLunchWindow[] = net.lunchWindows.map((w) => ({
    fromIso: new Date(w.fromMs).toISOString(),
    toIso: new Date(w.toMs).toISOString(),
    seconds: w.seconds,
  }))
  const breakWindows: DayTimelineBreakWindow[] = net.breakWindows.map((w) => ({
    fromIso: new Date(w.fromMs).toISOString(),
    toIso: new Date(w.toMs).toISOString(),
    seconds: w.seconds,
    ...(w.reason ? { reason: w.reason } : null),
  }))
  // Reuniones restadas (paridad con la plataforma): inter (vía buildNetGaps) +
  // intra de planilla. Viajan para el render gris; ausentes sin busy o sin
  // solape (shape compatible con las timelines que no traen reuniones).
  const allMeetingWindows = [...net.meetingWindows, ...intraMeetingWindows]
  const meetingWindows =
    allMeetingWindows.length > 0
      ? allMeetingWindows.map((w) => ({
          fromIso: new Date(w.fromMs).toISOString(),
          toIso: new Date(w.toMs).toISOString(),
          seconds: w.seconds,
        }))
      : undefined

  let minStart = items[0].startMs
  let maxEnd = items[0].endMs
  for (const item of items) {
    if (item.startMs < minStart) minStart = item.startMs
    if (item.endMs > maxEnd) maxEnd = item.endMs
  }

  let workSeconds = 0
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    if (intervals[i]?.isIdle === true) continue
    // Plataforma con tolerancia intra: los primeros M segundos netos son
    // trabajo; el remanente `net − M` ya viaja como gap (modelo planilla).
    const tolerance = toleranceOfItem(item)
    if (tolerance > 0) {
      workSeconds += Math.min(netTaskSeconds(item.startMs, item.endMs), tolerance)
      continue
    }
    if (intervals[i]?.isBache === true) continue
    // Modelo baches-overtime-in-tarea 2026-09-30: la fila de planilla aporta
    // `min(net, M)` (no el span crudo); su remanente ya viaja como gap arriba.
    workSeconds += item.workSeconds
  }
  const coveredGapSeconds = gaps
    .filter((gap) => gap.coveredBySwitch || (gap.coveredByInitiative?.length ?? 0) > 0)
    .reduce((sum, gap) => sum + gap.seconds, 0)
  const gapSeconds = gaps.reduce((sum, gap) => sum + gap.seconds, 0) - coveredGapSeconds
  const total = workSeconds + gapSeconds

  return {
    intervals,
    gaps,
    lunchWindows,
    breakWindows,
    ...(meetingWindows ? { meetingWindows } : null),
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

/**
 * Href de pill de célula (/seguimiento y /pm/seguimiento): preserva el rango
 * [desde, hasta] + el ?schema= ORIGINAL (valor crudo, para no perder
 * selecciones por nombre/task-id) y fija ?celula=. Puro y client-safe (sin
 * I/O): la page y <CelulaTabs> lo comparten, y los tests lo fijan.
 */
export function buildSeguimientoCelulaHref(
  basePath: string,
  args: {
    desde: string
    hasta: string
    /** ?schema= crudo de la URL ("" = ausente: se usa el fallback activo). */
    schemaParam: string
    /** Filtro concreto de la iniciativa activa (schema_id o task id). */
    activeFallback: string
    celula: string
  },
): string {
  const detailParams = new URLSearchParams({ desde: args.desde, hasta: args.hasta })
  if (args.schemaParam) detailParams.set("schema", args.schemaParam)
  else if (args.activeFallback) detailParams.set("schema", args.activeFallback)
  detailParams.set("celula", args.celula)
  return `${basePath}?${detailParams.toString()}`
}

/**
 * Href de pill de GRUPO de tareas (/seguimiento): espejo del de célula pero
 * fija ?grupo=<groupId> y NUNCA ?celula= — grupo y célula son scopes
 * excluyentes (decisión del usuario 2026-12-14): elegir grupo limpia la
 * célula y viceversa (el href de célula no lleva grupo). Preserva rango +
 * ?schema= crudo igual que el de célula. Puro y client-safe; los tests lo fijan.
 */
export function buildSeguimientoGrupoHref(
  basePath: string,
  args: {
    desde: string
    hasta: string
    /** ?schema= crudo de la URL ("" = ausente: se usa el fallback activo). */
    schemaParam: string
    /** Filtro concreto de la iniciativa activa (schema_id o task id). */
    activeFallback: string
    /** id del grupo de tareas (task_groups.id). */
    grupoId: string
  },
): string {
  const detailParams = new URLSearchParams({ desde: args.desde, hasta: args.hasta })
  if (args.schemaParam) detailParams.set("schema", args.schemaParam)
  else if (args.activeFallback) detailParams.set("schema", args.activeFallback)
  detailParams.set("grupo", args.grupoId)
  return `${basePath}?${detailParams.toString()}`
}

/**
 * Vista rápida de iniciativas (quick-view favorites, 2026-09-23): el popover
 * "+ N más" administra QUÉ pills se muestran en la fila (favoritos
 * per-user, en el orden del usuario); el filtrado sigue siendo single-select
 * (?schema= con UN solo valor, como siempre). Puro y client-safe: lo
 * comparten las pages (server) y el filtro (client).
 *
 * - `toggleVisibleKey`: agrega/quita UNA key del conjunto visible
 *   (deduplicado, preserva el orden; quitar lo ausente no hace nada).
 * - `hiddenInitiativeCount`: matemática del contador "+ N más" — cuántas
 *   iniciativas del catálogo quedan FUERA de la vista rápida
 *   (total − visibles, clamp ≥ 0). Nunca concatena iniciativas en la vista.
 */
export function toggleVisibleKey(current: ReadonlyArray<string>, key: string): string[] {
  const clean = key.trim()
  if (!clean) return [...current]
  if (current.includes(clean)) return current.filter((k) => k !== clean)
  return [...current, clean]
}

/**
 * Conjunto visible efectivo desde lo guardado: orden del usuario, solo keys
 * conocidas (las stale se dropean), sin duplicados. Los valores son opacos
 * (las comas NO se parten: "a,b" nunca fue un conjunto válido). Vacío = sin
 * favoritos: el caller muestra TODO sin persistir (fallback nunca-vacío).
 */
export function resolveVisibleKeys(
  stored: ReadonlyArray<string>,
  known: ReadonlySet<string>,
): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of stored) {
    if (typeof raw !== "string") continue
    const value = raw.trim()
    if (!value || !known.has(value) || seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}

/**
 * Matemática del contador "+ N más" de la vista rápida: cuántas iniciativas
 * quedan fuera de las pills visibles (total del catálogo − visibles
 * configuradas). Pura para fijarla con tests.
 */
export function hiddenInitiativeCount(totalCount: number, visibleCount: number): number {
  return Math.max(0, totalCount - visibleCount)
}
