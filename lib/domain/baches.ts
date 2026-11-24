/**
 * Reglas de negocio de baches. Viven en dominio para que UI, service y
 * sync compartan los mismos números sin arrastrar node:fs al cliente.
 *
 * Definición (tarea-y-espera 2026-09-14, supera a 2026-08-25 y a
 * baches-unificados): un bache es AL MENOS 10
 * minutos de EITHER:
 * - la propia tarea con net >=10 min (duración menos overlap lunch/breaks
 *   vía splitGapByWindows): "si una tarea misma tiene duración +10 min ya es
 *   un bache";
 * - la espera neta >=10 min hasta la siguiente tarea: "si luego tarda +10 min
 *   en pasar a otra tarea es bache".
 * Los gaps de 2-3 minutos son ritmo normal, no bache. Breaks/lunch excluidos
 * del net en la detección (12:55–14:05 + breaks 11:00–11:15/16:00–16:15
 * SIN cambios).
 *
 * Regla EXACTA de "tiempo libre" (2026-09-24, supera la identidad en 4
 * términos con tolerancia 2026-09-24):
 * 1. Todo lo ≤ tolerancia NO se cuenta — ni en conteo de pausas ni en
 *    segundos. La tolerancia NO suma a "libres".
 * 2. Lo > tolerancia y < 10 min se suma en el EXCESO como NETO
 *    (`pieza − tolerancia`, nunca la duración completa).
 * 3. Lo ≥ 10 min es bache tradicional (duración completa).
 * 3b. Gate por hueco (R4.3, 2026-09-25): un tramo sub-10-min de un hueco
 *    padre con neto ≥ 10 min post-pausas NO aporta exceso (el padre ya
 *    cuenta como bache). Misma regla que los buckets del server, que agrupan
 *    por hueco padre.
 * 4. "Libres" = baches + exceso (+ fuera de período, ver abajo).
 * 5. Los justificados SIEMPRE se descuentan: libres es NETO de justificados,
 *    tanto de bache como de exceso.
 * Fuera de período (gaps > tolerancia y < 10 min que empiezan fuera de
 * 09:15–13:00 / 14:00–17:00 ART): cuentan como pausa y tiempo en NETO
 * (`full − tolerancia`), no alimentan buckets ni son justificables.
 *
 * Fuente ÚNICA del piso: `BACHE_MIN_SECONDS = 600`. El parámetro canónico en
 * todos los builders es `thresholdSeconds` (segundos, default 600) —
 * `thresholdMin`/`thresholdMinutes` están deprecados (dividir/multiplicar por
 * 60 en el borde, nunca en el cálculo).
 */
export const BACHE_MIN_MINUTES = 10
export const BACHE_MIN_SECONDS = BACHE_MIN_MINUTES * 60

/**
 * Umbral FIJO de la alerta in-app por gap (10 min, spec 2026-09-30: 15 → 10).
 * NO usa task.gapThresholdSeconds (que es el umbral visual por tarea): la señal
 * de bache es una regla de negocio propia de la notificación. Vive en dominio
 * (puro, sin node:fs) para que `lib/services/seguimiento.ts` lo importe sin
 * crear un ciclo con `lib/services/task-sheets.ts` (ese ciclo + `require`
 * diferido rompía el chunk SSR de prod: `loadSupabaseWorkByPersonByDates is not
 * a function`, hotfix 2026-09-17).
 *
 * Aplica IGUAL a los dos tipos de bache: el inter (hueco entre filas/entregas)
 * y el intra (`net − M` de una misma fila de planilla). Un bache de 12 min
 * alerta in-app en la campanita (y NO en Slack, que arranca a los 20).
 */
export const NOTIFICATION_GAP_THRESHOLD_SECONDS = 10 * 60

/**
 * Umbral de "bache largo": una jornada (miembro-día) cuyo tiempo inactivo
 * acumulado lo alcanza cuenta como bache largo.
 */
export const LONG_BACHE_MINUTES = 30

/**
 * Minutos canónicos de bache (display unificado doble-modal Mai 2026-09-16):
 * `Math.round(s/60)`. Fuente ÚNICA para member-dialog + detail-dialogs +
 * pm-dashboard-core (que ya redondeaba). `formatDuration` hace floor y diverge
 * (1490 s → 24 vs 25); para baches usar siempre este helper, nunca floor.
 */
export function bacheMinutes(seconds: number): number {
  if (!Number.isFinite(seconds)) return 0
  return Math.max(0, Math.round(seconds / 60))
}

/**
 * Segundos para display exacto, SIN floats: 41.19999999999999 s → "41 s".
 * El valor puede venir de restas de ms; se redondea acá y nunca se imprime el
 * número crudo.
 */
export function formatSecondsExact(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return "—"
  return `${Math.max(0, Math.round(seconds))} s`
}

/**
 * Display canónico de baches: mismos minutos que `bacheMinutes`, formato
 * "X min" / "X h Y min" (round, no floor). Solo baches — otros formatos
 * (`formatDuration`) quedan intactos.
 */
export function formatBacheMinutes(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return "—"
  const minutes = bacheMinutes(seconds)
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`
}

/** ¿Este neto ES bache largo (≥30 min canónicos)? Misma regla en M1 y M2. */
export function isLongBacheSeconds(seconds: number): boolean {
  return bacheMinutes(seconds) >= LONG_BACHE_MINUTES
}

/**
 * M por defecto del modelo "bache overtime in-tarea" (2026-09-30) cuando la
 * tarea no trae un `maxGapToleranceSeconds` válido: M6 = 180, sin migración.
 * Vive en el dominio (hoja) para que la timeline y los servicios compartan el
 * MISMO default; los servicios lo re-exportan.
 */
export const INTRA_OVERTIME_DEFAULT_TOLERANCE_SECONDS = 180

/**
 * Umbral de Slack para baches CERRADOS (los que llegan con el sync, cuando la
 * fila aterriza en el server): cualquier tipo ≥ 15 min → DM al supervisor
 * (2026-10-30: 20 → 15; antes 25). El copy distingue el tipo: "en una misma
 * tarea" (intra, `net − M`) vs "entre tareas" (inter). Los baches que quedan
 * entre el umbral in-app (`NOTIFICATION_GAP_THRESHOLD_SECONDS`, 10 min) y este
 * siguen SOLO en la campanita (ej.: un bache de 12 min alerta in-app, no manda
 * DM).
 *
 * NOTA (spec 2026-09): NO existe aviso en tiempo real ni re-aviso cada 5 min
 * — con timestamps de inicio/fin por fila, la "tarea abierta" es invisible
 * hasta que se envía, así que la inactividad de una misma tarea solo se
 * computa y notifica UNA vez, al sync. El modelo de re-avisos en vivo se
 * retiró: no era medible con el origen de datos.
 */
export const SLACK_BACHE_MIN_SECONDS = 15 * 60

/**
 * Umbral del aviso de bache ACUMULADO del día (2026-10-30): cuando la suma de
 * los baches canónicos de una persona en el día —todas las iniciativas, sin los
 * tramos cubiertos por un cambio de iniciativa y con el piso
 * `BACHE_MIN_SECONDS`— llega a 40 min, se avisa por in-app + Slack. Si el
 * acumulado se concentra en UNA iniciativa, ese mismo umbral se alcanza dentro
 * de ella y el copy lo muestra primero. El total NUNCA se recalcula acá: sale
 * de `buildUnifiedDayTimeline` (mismo motor que toda la app).
 */
export const ACCUMULATED_BACHE_MIN_SECONDS = 40 * 60


/** "1500" → "25 minutos"; "5400" → "1 h 30 min". */
export function formatAbsenceDuration(seconds: number): string {
  const minutes = Math.max(0, Math.round(seconds / 60))
  if (minutes < 60) return `${minutes} minutos`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest > 0 ? `${hours} h ${String(rest).padStart(2, "0")} min` : `${hours} h`
}

/**
 * Mensaje de bache CERRADO por Slack, con hora de inicio y fin de la ventana.
 * kind "intra":  "X tuvo un bache de 45 minutos en una misma tarea, en T (de 10:00 a 10:45)"
 * kind "inter":  "X tuvo un bache de 45 minutos entre tareas, en T (de 10:05 a 10:50)"
 */
export function buildClosedBacheMessage(
  name: string,
  seconds: number,
  taskLabel: string,
  fromHHMM: string,
  toHHMM: string,
  kind: "intra" | "inter",
): string {
  const where = kind === "intra" ? "en una misma tarea" : "entre tareas"
  return `${name} tuvo un bache de ${formatAbsenceDuration(seconds)} ${where}, en ${taskLabel} (de ${fromHHMM} a ${toHHMM})`
}

/**
 * Mensaje de bache ACUMULADO del día por Slack (2026-10-30): total canónico +
 * desglose por iniciativa (mayor primero). Si el acumulado está concentrado en
 * una sola iniciativa, el desglose lo deja evidente.
 *
 *   "Juan Perez acumuló 45 minutos de bache hoy (Precios 30 min · Tag 15 min)"
 */
export function buildAccumulatedBacheMessage(
  name: string,
  totalSeconds: number,
  byInitiative: ReadonlyArray<{ initiative: string; seconds: number }>,
): string {
  const parts = byInitiative
    .filter((bucket) => bucket.seconds > 0)
    .map((bucket) => `${bucket.initiative} ${formatBacheMinutes(bucket.seconds)}`)
  const detail = parts.length > 0 ? ` (${parts.join(" · ")})` : ""
  return `${name} acumuló ${formatAbsenceDuration(totalSeconds)} de bache hoy${detail}`
}


/**
 * Tono de una fila de bache con justificaciones (spec V1 2026-09-10): AZUL
 * solo cuando TODO el tiempo inactivo está justificado (nada sin justificar
 * y algo justificado); en cualquier otro caso, rojo/ámbar de siempre.
 * Vive en dominio para que el service y la UI compartan la regla.
 */
export function bacheTone(justifiedMinutes: number, unjustifiedMinutes: number): "justified" | "gap" {
  return unjustifiedMinutes === 0 && justifiedMinutes > 0 ? "justified" : "gap"
}

/**
 * Origen visible del bache Supabase (2026-09-14, supervisor): "en-tarea" =
 * pausa dentro de una tarea abierta (kind self, net >=10min) vs
 * "entre-tareas" = espera hasta la próxima (kind gap, net >=10min). Solo
 * etiqueta (los colores de severidad rojo/ámbar no cambian). Fuente ÚNICA de
 * labels + tooltips para timeline, diálogo, baches-view y PM.
 */
export type BacheOrigin = "en-tarea" | "entre-tareas"

export const BACHE_ORIGIN_LABEL: Record<BacheOrigin, string> = {
  "en-tarea": "En tarea",
  "entre-tareas": "Entre tareas",
}

export const BACHE_ORIGIN_TIP: Record<BacheOrigin, string> = {
  "en-tarea": "En tarea: pausa dentro de una tarea abierta ≥10min (neto, sin almuerzo/breaks)",
  "entre-tareas": "Entre tareas: espera hasta la próxima ≥10min",
}

/** kind canónico self|gap → origen visible (self = en-tarea, gap = entre-tareas). */
export function bacheOriginOfKind(kind: "self" | "gap"): BacheOrigin {
  return kind === "self" ? "en-tarea" : "entre-tareas"
}

// ---------------------------------------------------------------------------
// Motivo del corte lunch vs break (fix etiquetas 2026-09-14)
//
// El splitter parte un bache en piezas netas cuando cruza una pausa excluida
// (almuerzo 12:55–14:05 + breaks 11:00–11:15/16:00–16:15). Las etiquetas
// decían siempre "almuerzo excluido" aunque el corte fuera un break
// (caso 15:49→16:26: el corte 16:00–16:15 es BREAK, no almuerzo 13→14).
// Fuente ÚNICA de motivos + copy para timeline, diálogo, baches-view y PM.
// ---------------------------------------------------------------------------

/** Motivo de una ventana excluida que parte un bache en piezas netas. */
export type PauseCutReason = "lunch" | "break-morning" | "break-afternoon"

/** Ventana legible por motivo (misma numeración que el splitter, sin cambios). */
export const PAUSE_CUT_WINDOW_LABEL: Record<PauseCutReason, string> = {
  lunch: "almuerzo 12:55–14:05",
  "break-morning": "break 11:00–11:15",
  "break-afternoon": "break 16:00–16:15",
}

/** Orden canónico para etiquetas estables (mañana → almuerzo → tarde). */
const PAUSE_CUT_ORDER: Record<PauseCutReason, number> = {
  "break-morning": 0,
  lunch: 1,
  "break-afternoon": 2,
}

/** Deduplica + ordena motivos para etiquetas estables. */
export function sortedPauseCutReasons(reasons: readonly PauseCutReason[]): PauseCutReason[] {
  return [...new Set(reasons)].sort((a, b) => PAUSE_CUT_ORDER[a] - PAUSE_CUT_ORDER[b])
}

/**
 * Sustantivo de la exclusión para "Excluye … (X no contados)":
 * "almuerzo 12:55–14:05" / "break 16:00–16:15" / "almuerzo … + break …".
 */
export function pauseCutExclusionNoun(reasons: readonly PauseCutReason[]): string {
  const sorted = sortedPauseCutReasons(reasons)
  if (sorted.length === 0) return "pausa"
  return sorted.map((r) => PAUSE_CUT_WINDOW_LABEL[r]).join(" + ")
}

/** "almuerzo 12:55–14:05 excluido" / "… + … excluidos" (parte tras "neto, "/"pausa neta, "). */
export function pauseCutExclusionText(reasons: readonly PauseCutReason[]): string {
  const sorted = sortedPauseCutReasons(reasons)
  if (sorted.length === 0) return "pausa excluida"
  const noun = sorted.map((r) => PAUSE_CUT_WINDOW_LABEL[r]).join(" + ")
  return sorted.length === 1 ? `${noun} excluido` : `${noun} excluidos`
}

/** Etiqueta por tramo neto: "neto, break 16:00–16:15 excluido". */
export function pauseCutPieceLabel(reasons: readonly PauseCutReason[]): string {
  return `neto, ${pauseCutExclusionText(reasons)}`
}

/** Variante para esperas: "pausa neta, break 16:00–16:15 excluido". */
export function pauseCutGapLabel(reasons: readonly PauseCutReason[]): string {
  return `pausa neta, ${pauseCutExclusionText(reasons)}`
}

/**
 * Badge del bache cortado: específico con una sola ventana
 * ("corta en almuerzo" / "corta en break 16:00–16:15"), genérico con varias
 * ("corta en pausa (almuerzo/break)"). Sin motivos → genérico (nunca miente
 * "almuerzo" cuando el corte fue un break).
 */
export function pauseCutHeaderLabel(reasons: readonly PauseCutReason[]): string {
  const sorted = sortedPauseCutReasons(reasons)
  if (sorted.length === 1) {
    if (sorted[0] === "lunch") return "corta en almuerzo"
    return `corta en ${PAUSE_CUT_WINDOW_LABEL[sorted[0] as PauseCutReason]}`
  }
  return "corta en pausa (almuerzo/break)"
}

// ---------------------------------------------------------------------------
// Breaks oficiales de la jornada (spec del usuario 2026-09-14, vigente
// forward-only desde 2026-09-23: revierte la regla flexible 2026-09-16)
//
// Existen DOS breaks además del almuerzo: mañana 11:00–11:15 y tarde
// 16:00–16:15 ART. Se tratan EXACTAMENTE igual que el almuerzo —el tramo del
// gap que cae dentro NO es bache— con UNA diferencia: NO tienen período de
// gracia, se resta el tramo EXACTO (el almuerzo tiene 12:55–14:05, con 5 min
// de gracia a cada lado).
//
// Fuente ÚNICA: la importan Sheets (lib/services/task-sheets.ts) y el dominio
// de seguimiento (lib/domain/seguimiento.ts). No duplicar estos números.
// ---------------------------------------------------------------------------

/** Ventana horaria en segundos desde medianoche ART. */
export type DayWindowSec = { startSec: number; endSec: number }

/** Breaks oficiales: mañana 11:00–11:15 y tarde 16:00–16:15 ART. */
export const BREAK_WINDOWS_SEC: readonly DayWindowSec[] = [
  { startSec: 11 * 3600, endSec: 11 * 3600 + 15 * 60 },
  { startSec: 16 * 3600, endSec: 16 * 3600 + 15 * 60 },
]

/**
 * Corte de jornada del MOTOR (regla del usuario 2026-11-20): todo lo que pasa
 * de las 17:30 ART no se cuenta — ni trabajo, ni bache, ni exceso. Una tarea
 * dejada abierta hasta las 21:00 no inventa tres horas de inactividad: el
 * motor recorta toda ventana contra este borde.
 *
 * Es un corte DURO y siempre igual para el motor (no es jornada por turno):
 * la jornada se cierra a las 17:30 para todos. Fuente única — lo importan el
 * dominio de seguimiento (plataforma) y los extractores de planilla.
 */
export const ENGINE_DAY_END_SEC = 17 * 3600 + 30 * 60

/**
 * Recorta [fromSec, toSec] (segundos del día ART) al corte del motor.
 * Devuelve `null` cuando no queda ancho (arranca en/después del corte).
 */
export function clipToEngineDay(
  fromSec: number,
  toSec: number,
): { fromSec: number; toSec: number } | null {
  if (!Number.isFinite(fromSec) || !Number.isFinite(toSec)) return null
  const from = Math.max(0, fromSec)
  const to = Math.min(ENGINE_DAY_END_SEC, toSec)
  return to > from ? { fromSec: from, toSec: to } : null
}

/**
 * Superposición (segundos) de [fromSec, toSec] con las ventanas de break.
 * Misma fórmula de overlap exacto que la gracia de almuerzo
 * (`max(0, min(to, FIN) − max(from, INICIO))` por ventana): tocarse en el
 * borde no cuenta. Las ventanas de break no se solapan entre sí, así que la
 * suma no duplica.
 */
export function overlapWithBreaksSec(fromSec: number, toSec: number): number {
  let total = 0
  for (const window of BREAK_WINDOWS_SEC) {
    total += Math.max(0, Math.min(toSec, window.endSec) - Math.max(fromSec, window.startSec))
  }
  return total
}

/** Motivo del break por su inicio (11:00 = mañana, 16:00 = tarde). */
export function breakReasonOfStartSec(startSec: number): PauseCutReason {
  return startSec < 12 * 3600 ? "break-morning" : "break-afternoon"
}

/**
 * "HH:MM", "HH:MM:SS" o "YYYY-MM-DD HH:MM:SS" (wall-clock ART) → segundos
 * desde medianoche ART; null si no parsea. Acepta los dos formatos que viajan
 * en `BacheItem.from/to` (planilla wall completo, Supabase "HH:MM").
 * Se conserva tras el revert flexible→fijo porque los agregados Supabase
 * la siguen usando para parsear ventanas "HH:MM".
 */
export function parseBacheDaySeconds(value: string): number | null {
  const trimmed = value.trim()
  const hmMatch = trimmed.match(/^(\d{2}):(\d{2})(?::(\d{2}))?$/)
  if (hmMatch) {
    const hours = Number(hmMatch[1])
    const minutes = Number(hmMatch[2])
    const seconds = hmMatch[3] !== undefined ? Number(hmMatch[3]) : 0
    if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) return null
    if (hours > 23 || minutes > 59 || seconds > 59) return null
    return hours * 3600 + minutes * 60 + seconds
  }
  const stampMatch = trimmed.match(/^\d{4}-\d{2}-\d{2} (\d{2}):(\d{2}):(\d{2})$/)
  if (stampMatch) {
    const hours = Number(stampMatch[1])
    const minutes = Number(stampMatch[2])
    const seconds = Number(stampMatch[3])
    if (hours > 23 || minutes > 59 || seconds > 59) return null
    return hours * 3600 + minutes * 60 + seconds
  }
  return null
}

// ---------------------------------------------------------------------------
// Neto de ventana HH:MM para justificaciones (fix wall-vs-net 2026-09-14)
//
// Una justificación ancla a una ventana (fecha, desde, hasta) pero guardaba
// minutos WALL (ej: Juana 11:02→11:44 = 41' wall). La card restaba ese wall
// del total NETO (61' = 1757s + 1916s) y mostraba 41+20; el detalle mostraba
// los nets por ventana (29+32). Dual accounting.
//
// Fuente ÚNICA del neto sin meetings: raw − lunch (12:55–14:05, misma
// numeración que el splitter, sin cambios) − breaks exactos. Es la misma
// matemática que `splitGapByWindows` para ventanas intradía (las exclusiones
// no se solapan, el complemento suma igual) sin importar `gapDate` (ART fijo,
// sin DST). Los meetings (busy) NO entran acá a propósito: el total del día
// (`gapSeconds`, que sí los incluye) cape la suma como segunda red.
// ---------------------------------------------------------------------------

/** Almuerzo con gracia: 12:55–14:05 ART (misma numeración que el splitter). */
export const LUNCH_GRACE_START_SEC = (12 * 60 + 55) * 60
export const LUNCH_GRACE_END_SEC = (14 * 60 + 5) * 60

/** "11:02" → segundos desde medianoche ART; null si no es HH:MM. */
export function parseHMToSecondsOfDay(hm: string): number | null {
  const match = hm.trim().match(/^(\d{2}):(\d{2})/)
  if (!match) return null
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || hours > 23 || minutes > 59) return null
  return hours * 3600 + minutes * 60
}

/**
 * Neto en segundos de una ventana HH:MM→HH:MM (sin meetings).
 * Ventana inválida o invertida → 0 (no se puede justificar).
 */
export function netSecondsOfWindowHM(windowFrom: string, windowTo: string): number {
  const fromSec = parseHMToSecondsOfDay(windowFrom)
  const toSec = parseHMToSecondsOfDay(windowTo)
  if (fromSec === null || toSec === null || toSec <= fromSec) return 0
  // Corte de jornada del motor (17:30 ART): una ventana que termina después
  // no habilita justificar minutos que el motor ni cuenta.
  const clipped = clipToEngineDay(fromSec, toSec)
  if (!clipped) return 0
  const raw = clipped.toSec - clipped.fromSec
  const lunchOverlap = Math.max(
    0,
    Math.min(clipped.toSec, LUNCH_GRACE_END_SEC) - Math.max(clipped.fromSec, LUNCH_GRACE_START_SEC),
  )
  return Math.max(0, raw - lunchOverlap - overlapWithBreaksSec(clipped.fromSec, clipped.toSec))
}

/** Neto en minutos (redondeado) de una ventana HH:MM→HH:MM. */
export function netMinutesOfWindowHM(windowFrom: string, windowTo: string): number {
  return Math.round(netSecondsOfWindowHM(windowFrom, windowTo) / 60)
}

/** Aporte justificado de UNA ventana, en segundos: min(wall, net). */
export function clampedJustificationSeconds(wallMinutes: number, windowFrom: string, windowTo: string): number {
  return Math.max(0, Math.min(Math.round(wallMinutes * 60), netSecondsOfWindowHM(windowFrom, windowTo)))
}

/** Minutos a registrar (create-time): min(wall, net redondeado). */
export function clampJustificationMinutesToNet(wallMinutes: number, windowFrom: string, windowTo: string): number {
  return Math.max(0, Math.min(Math.round(wallMinutes), netMinutesOfWindowHM(windowFrom, windowTo)))
}

// ---------------------------------------------------------------------------
// Reuniones de Google Calendar (exclusión total de baches, tick 20min
// 2026-09-16)
//
// Orden canónico: lunch+breaks → meeting. El almuerzo/breaks se restan PRIMERO (vía
// `splitGapByWindows` o la fórmula neta); la reunión se resta DESPUÉS
// sobre el neto post-pausas — NUNCA sobre el wall (una reunión dentro del
// almuerzo 12:55–14:05 no descuenta dos veces).
//
// Client-safe: puro, sin node:fs, importable desde UI y dominio. Los helpers
// en segundos ART espejan `overlapWithBusy` de task-sheets (que los reusa);
// los de ms UTC sirven al canónico Supabase (`buildNetGaps`/`buildDayTimeline`)
// donde los intervalos ya viajan en ms.
// ---------------------------------------------------------------------------

/** Tramo "ocupado" (reunión) en segundos del día ART — espejo client-safe de `BusyInterval`. */
export type MeetingBusyInterval = { startSec: number; endSec: number }

/** Ventana de reunión en ms UTC — unidad del canónico Supabase. */
export type MeetingWindowMs = { fromMs: number; toMs: number }

/**
 * Superposición total de [fromSec, toSec] con busy (segundos ART). Los busy
 * se procesan ordenados con cursor mergeado para no contar dos veces cuando
 * las reuniones se solapan entre sí. Puro, testeable sin BD.
 */
export function overlapBusySeconds(
  fromSec: number,
  toSec: number,
  busy: ReadonlyArray<MeetingBusyInterval> = [],
): number {
  if (busy.length === 0 || !(toSec > fromSec)) return 0
  const sorted = [...busy].sort((a, b) => a.startSec - b.startSec)
  let total = 0
  let cursor = fromSec
  for (const b of sorted) {
    if (b.endSec <= cursor || b.startSec >= toSec) continue
    const start = Math.max(cursor, b.startSec)
    const end = Math.min(toSec, b.endSec)
    total += Math.max(0, end - start)
    cursor = Math.max(cursor, end)
  }
  return total
}

/**
 * Complemento de [fromSec, toSec] sin los tramos ocupados por reuniones
 * (segundos ART). Espeja EXACTAMENTE la semántica de merge de
 * `overlapBusySeconds` (reuniones ordenadas, cursor que avanza, solapadas no
 * cuentan doble): devuelve los tramos libres donde puede vivir el exceso. Un
 * `busy` vacío devuelve el rango entero.
 */
export function subtractBusyRanges(
  fromSec: number,
  toSec: number,
  busy: ReadonlyArray<MeetingBusyInterval> = [],
): ExcessPiece[] {
  if (!Number.isFinite(fromSec) || !Number.isFinite(toSec) || !(toSec > fromSec)) return []
  if (busy.length === 0) return [{ fromSec, toSec }]
  const sorted = [...busy].sort((a, b) => a.startSec - b.startSec)
  const ranges: ExcessPiece[] = []
  let cursor = fromSec
  for (const interval of sorted) {
    if (interval.endSec <= cursor) continue
    if (interval.startSec >= toSec) break
    const start = Math.max(cursor, interval.startSec)
    if (start > cursor) ranges.push({ fromSec: cursor, toSec: Math.min(start, toSec) })
    cursor = Math.max(cursor, Math.min(toSec, interval.endSec))
    if (cursor >= toSec) break
  }
  if (cursor < toSec) ranges.push({ fromSec: cursor, toSec })
  return ranges
}

/**
 * Overlap de reunión sobre el NETO post-almuerzo (anti doble-resta
 * 2026-09-16): parte [fromSec, toSec] por la ventana de almuerzo y suma el
 * overlap por tramo sobreviviente. Una reunión 100 % dentro del almuerzo da
 * 0 (el almuerzo ya la excluyó); una que lo cruza solo descuenta lo que cae
 * fuera del almuerzo.
 */
export function meetingOverlapPostLunchSec(
  fromSec: number,
  toSec: number,
  busy: ReadonlyArray<MeetingBusyInterval> = [],
): number {
  if (busy.length === 0 || !Number.isFinite(fromSec) || !Number.isFinite(toSec) || !(toSec > fromSec)) return 0
  const lunchStart = Math.max(fromSec, LUNCH_GRACE_START_SEC)
  const lunchEnd = Math.min(toSec, LUNCH_GRACE_END_SEC)
  if (lunchEnd > lunchStart) {
    let total = 0
    if (fromSec < lunchStart) total += overlapBusySeconds(fromSec, lunchStart, busy)
    if (lunchEnd < toSec) total += overlapBusySeconds(lunchEnd, toSec, busy)
    return total
  }
  return overlapBusySeconds(fromSec, toSec, busy)
}

/**
 * Superposición total de [fromMs, toMs] con ventanas de reunión en ms UTC
 * (para el canónico: las piezas ya vienen post-lunch desde el splitter, así
 * que el overlap acá nunca dobla el almuerzo). Merge con cursor, clamp ≥0.
 */
export function overlapMeetingMs(
  fromMs: number,
  toMs: number,
  busy: ReadonlyArray<MeetingWindowMs> = [],
): number {
  if (busy.length === 0 || !Number.isFinite(fromMs) || !Number.isFinite(toMs) || !(toMs > fromMs)) return 0
  const sorted = [...busy]
    .filter((b) => Number.isFinite(b.fromMs) && Number.isFinite(b.toMs) && b.toMs > b.fromMs)
    .sort((a, b) => a.fromMs - b.fromMs)
  let totalMs = 0
  let cursor = fromMs
  for (const b of sorted) {
    if (b.toMs <= cursor || b.fromMs >= toMs) continue
    const start = Math.max(cursor, b.fromMs)
    const end = Math.min(toMs, b.toMs)
    totalMs += Math.max(0, end - start)
    cursor = Math.max(cursor, end)
  }
  return totalMs / 1000
}

// ---------------------------------------------------------------------------
// Exceso acumulable por período (rework-baches 2026-09-23)
//
// Qué resuelve: hace visible la inactividad SUB-10-min. Una pieza < 10 min
// (BACHE_MIN_SECONDS) que supera el máximo tolerable por tarea aporta
// `max(0, pieza - tolerancia)` como EXCESO, acumulado por período (mañana
// 09:15-13:00 / tarde 14:00-17:00 ART). Sin tope: todo lo que cae en el
// período suma (decisión 2026-11-19).
//
// Regla DURA (cero doble conteo, R4): una pieza ≥ 10 min ES un bache y aporta
// 0 exceso; el exceso nunca re-cuenta segundos ya contados como bache.
//
// Puro y client-safe (sin node:fs): lo consumen el dominio, el service y la UI.
// ---------------------------------------------------------------------------

/** Período de jornada donde acumula el exceso. */
export type ExcessPeriod = "morning" | "afternoon"

/**
 * Máximo tolerable de PLATAFORMA (Supabase), en segundos (rework-baches F6.5).
 *
 * Las iniciativas de plataforma NO tienen configuración por tarea: no existe
 * una fila en `tasks` con `max_gap_tolerance_seconds` para `supabase:<schema>`.
 * El descuento por pieza del modelo de exceso usa este valor ÚNICO, así que el
 * cálculo es idéntico al de planilla cuando la tarea de planilla declara la
 * misma tolerancia (R9.1, paridad de fuentes). Mismo valor que el default de
 * DDL de la 081, para no inventar una escala nueva.
 *
 * Cambiarlo es un cambio de producto: TODO el exceso de plataforma (overview,
 * diálogo, buckets persistidos y clamp de justificación) se mueve con él.
 */
export const SUPABASE_MAX_GAP_TOLERANCE_SECONDS = 120

/** Períodos de exceso en segundos desde medianoche ART (fuente ÚNICA). */
export const EXCESS_PERIODS_SEC: ReadonlyArray<{
  period: ExcessPeriod
  startSec: number
  endSec: number
}> = [
  { period: "morning", startSec: (9 * 60 + 15) * 60, endSec: 13 * 3600 },
  { period: "afternoon", startSec: 14 * 3600, endSec: 17 * 3600 },
]

/** Label legible de cada período (fuente ÚNICA para la UI). */
export const EXCESS_PERIOD_LABEL: Record<ExcessPeriod, string> = {
  morning: "Mañana (09:15–13:00)",
  afternoon: "Tarde (14:00–17:00)",
}

/** Período de exceso que contiene un instante (segundos del día ART), o null. */
export function excessPeriodOfSecondsOfDay(sec: number): ExcessPeriod | null {
  if (!Number.isFinite(sec)) return null
  for (const period of EXCESS_PERIODS_SEC) {
    if (sec >= period.startSec && sec < period.endSec) return period.period
  }
  return null
}

/** Tramo de un hueco, en segundos desde medianoche ART (borde = no cuenta). */
export type ExcessPiece = { fromSec: number; toSec: number }

/** Acumulado de exceso de un período (sin tope desde 2026-11-19). */
export type ExcessBucket = { period: ExcessPeriod; excessSeconds: number }

/**
 * Clasifica una pieza ya neta de pausas (segundos):
 * - `>= BACHE_MIN_SECONDS` (600) → "bache" (0 exceso, regla dura R4);
 * - `< 600` y `> maxToleranceSeconds` → "excess";
 * - el resto (≤ tolerancia, o no positiva) → "ignored".
 */
export function classifyPieceSeconds(
  pieceSeconds: number,
  maxToleranceSeconds: number,
): "bache" | "excess" | "ignored" {
  if (!Number.isFinite(pieceSeconds) || pieceSeconds <= 0) return "ignored"
  if (pieceSeconds >= BACHE_MIN_SECONDS) return "bache"
  return pieceSeconds > maxToleranceSeconds ? "excess" : "ignored"
}

/**
 * Aporte de UNA pieza neta al exceso de su período (segundos, fuente ÚNICA
 * para los totales de bucket y para las filas auditables del desplegable): el
 * tramo COMPLETO cuando la pieza clasifica como cortito/exceso, 0 en otro caso.
 *
 * Modelo bache-overtime-in-tarea 2026-09-30: la tolerancia M NO se resta del
 * aporte — es solo el PISO de clasificación (`M < G < 600` → cortito = `G`
 * completo). Fuente única con `accumulateCortitoBucketsByMemberDate`, así la
 * suma de los aportes del audit cierra exactamente con el total del período.
 */
export function excessContributionSeconds(
  pieceSeconds: number,
  maxToleranceSeconds: number,
): number {
  if (classifyPieceSeconds(pieceSeconds, maxToleranceSeconds) !== "excess") return 0
  return Math.max(0, pieceSeconds)
}

// ---------------------------------------------------------------------------
// Counted pauses (rework-baches 2026-09-24, user request: parity + pause model)
// ---------------------------------------------------------------------------

/**
 * Aggregated pause totals of one (member, date) under the NEW pause model.
 * Pure and client-safe: computed server-side by `getTaskSheetView` (sheets)
 * and client-side by `MemberTimeline` (platform) from the same helper.
 *
 * Regla EXACTA de "tiempo libre" (2026-09-24, supera la identidad en 4
 * términos con tolerancia): la tolerancia NUNCA suma. Invariante a nivel
 * segundos, exacta, sobre el objeto de totales:
 * `seconds === bacheSeconds + excessNetSeconds + offPeriodSeconds`.
 * El header se lee corto ("X libres · N pausas") con este desglose en el
 * hover tooltip; el modal audit lista filas a nivel minutos de display
 * (aportes que redondean a "0 min" excluidos — suman 0 min, así los totales
 * de bucket en minutos no cambian).
 */
export type SheetPauseTotals = {
  /** Counted pauses: excess + bache (covered and micro gaps excluded). */
  count: number
  /** Gaps contributing excess (> tolerance, < 10 min). */
  excessCount: number
  /** Baches (>= 10 min, inter- and intra-task alike). */
  bacheCount: number
  /**
   * "Libres" en segundos (NETO de tolerancia, BRUTO de justificados — el
   * header resta lo justificado vía `justifiedSeconds`/`justifiedExcessSeconds`
   * de la capa canónica; ver `summarizeBacheTotals` para el neto pendiente):
   * baches (duración completa) + exceso neto en período (Σ pieza −
   * tolerancia) + fuera de período neto (Σ full − tolerancia).
   */
  seconds: number
  /**
   * Full seconds of the bache gaps (>= 10 min). Reconstructible from the
   * modal: it is the total of the listed bache windows (fix header-vs-modal
   * 2026-09-24: "2 h 16 libres" could not be rebuilt from the detail).
   */
  bacheSeconds: number
  /**
   * Net excess seconds of the IN-PERIOD excess gaps (Σ piece − tolerance,
   * before the 1 h per-period cap). Reconstructible from the modal: it is the
   * total of the excess buckets (same start-of-gap period assignment as the
   * audit list — a gap straddling a period boundary may differ by seconds
   * from the server buckets, which split ranges by period).
   */
  excessNetSeconds: number
  /**
   * NET excess seconds of excess-kind gaps starting OUTSIDE both excess
   * periods (09:15–13:00 / 14:00–17:00 ART): Σ (full − tolerance). They count
   * as pauses and free time in the header but feed no bucket — the modal
   * lists them in the dedicated "fuera de período" section so every header
   * second stays listed. NOT justifiable (no bucket anchor exists).
   */
  offPeriodSeconds: number
}

/** Zero totals (stable shape for members/days without counted pauses). */
export const EMPTY_PAUSE_TOTALS: SheetPauseTotals = {
  count: 0,
  excessCount: 0,
  bacheCount: 0,
  seconds: 0,
  bacheSeconds: 0,
  excessNetSeconds: 0,
  offPeriodSeconds: 0,
}

/**
 * A gap window in the unit the pause count understands: net seconds plus
 * whether it is covered by work in another initiative (a switch, never a
 * pause). Inter- and intra-task gaps travel in the SAME gap lists on both
 * surfaces (`DayTimeline.gaps` on platform, `TaskGapDetail[]` on sheets),
 * so the helper is agnostic to that distinction: anything >= 10 min counts
 * as bache either way.
 *
 * Tolerance attribution (domain decision, 2026-09-24): the gap is read with
 * the tolerance of the INITIATIVE BEING VIEWED, not with the tolerance of
 * the task on either side of the gap. Rationale: the report is scoped to one
 * initiative and its bache/excess buckets are computed per (person, task)
 * with that task's own tolerance (`computeSheetExcessBuckets` / the writer
 * persist per task; platform uses the single `SUPABASE_MAX_GAP_TOLERANCE_SECONDS`
 * constant because Supabase initiatives have no per-task row). Reading the
 * count with any other task's tolerance would diverge from the buckets the
 * same view totals. Covered gaps are excluded before classifying.
 *
 * Parent gate (2026-09-25, R4.3 — misma regla que el canónico de plataforma):
 * un tramo sub-10-min de un hueco padre con neto >= 10 min NO aporta exceso.
 * El caller pasa `parentNetSeconds` cuando el tramo viene partido por pausas;
 * ausente = tramo único (el gate usa los propios `seconds`, idéntico a
 * siempre).
 *
 * Unidad TRAMO (2026-09-28, header == modal): cada tramo visible se clasifica
 * SOLO por sus propios segundos. Un tramo cuenta como bache únicamente si ÉL
 * llega a 10 min — el mismo filtro que `buildNetGaps` counted usa para listar
 * las ventanas del modal. Un tramo sub-10-min de un padre bache no aporta
 * bache (sus segundos quedan fuera del término) ni exceso (gate R4.3 de
 * arriba): no se lista en ninguna sección del modal, así que el header
 * tampoco lo suma (bug 21 vs 17: el tramo pre-break 10:55→11:00 sumaba 4-5'
 * al header que el modal nunca listaba). `parentKey` se conserva en la firma
 * por compatibilidad pero ya no agrupa tramos para los totales.
 *
 * Filtro de filas con aporte 0 (paridad con el audit del modal
 * `groupTimelineGapsByExcessBucket`, 2026-09-28): un exceso cuyo aporte neto
 * redondea a "0 min" en display (`bacheMinutes(neto) <= 0`) no cuenta como
 * pausa (el modal no lo lista) aunque sus segundos netos siguen sumando al
 * término — 0 min visibles, misma cuenta de pausas en ambas superficies.
 *
 * PIEZAS YA NETAS (`alreadyNetted`, baches-overtime-in-tarea 2026-09-30): el
 * remanente intra (`net − M`) llega con M YA restado, así que NO se le puede
 * volver a aplicar el piso de tolerancia (`tolerance`) — un remanente de 420 s
 * con M=180 es CORTITO, no un micro a ignorar. Con `alreadyNetted: true` la
 * pieza se clasifica con piso 0: `<= 0` ignorado, `>= 600` bache, el resto
 * exceso que aporta sus segundos COMPLETOS. La asignación de período, la
 * cobertura (`covered`) y la identidad
 * `seconds === bacheSeconds + excessNetSeconds + offPeriodSeconds` no cambian.
 */
export function countCountedPauses(
  gaps: ReadonlyArray<{
    seconds: number
    covered?: boolean
    period?: ExcessPeriod | null
    parentNetSeconds?: number
    parentKey?: string | null
    /**
     * La tolerancia ya fue restada del `seconds` (remanente intra): no se
     * re-aplica el piso. Default `false` = comportamiento histórico.
     */
    alreadyNetted?: boolean
  }>,
  maxToleranceSeconds: number,
): SheetPauseTotals {
  const tolerance = Number.isFinite(maxToleranceSeconds) ? Math.max(0, maxToleranceSeconds) : 0
  // Piso por pieza: 0 para el remanente ya neto (piso de clasificación nada
  // más; el aporte del cortito sigue siendo el tramo completo).
  const pieceFloorOf = (gap: { alreadyNetted?: boolean }): number =>
    gap.alreadyNetted === true ? 0 : tolerance
  let excessCount = 0
  let bacheCount = 0
  let seconds = 0
  let bacheSeconds = 0
  let excessNetSeconds = 0
  let offPeriodSeconds = 0
  for (const gap of gaps) {
    if (gap.covered === true) continue
    const full = Math.max(0, gap.seconds)
    const floor = pieceFloorOf(gap)
    // Unidad TRAMO (2026-09-28): el tramo es bache solo si ÉL llega a 10 min
    // (mismo filtro que `buildNetGaps` counted, que lista el modal).
    if (classifyPieceSeconds(full, floor) === "bache") {
      bacheCount += 1
      bacheSeconds += full
      seconds += full
      continue
    }
    if (classifyPieceSeconds(full, floor) === "ignored") continue
    // Gate por hueco (R4.3): tramo sub-10-min de un padre bache (>= 10 min
    // netos post-pausas) no aporta exceso — igual que los buckets del server
    // y que el audit del modal, que lo excluyen por `parentNetSeconds`. Con
    // la unidad tramo tampoco aporta bache: queda fuera de ambos términos
    // (no se lista en ningún lado, así que el header no lo suma).
    // Las piezas `alreadyNetted` viajan sin `parentNetSeconds` (su neto ES el
    // remanente), así que el gate usa `full` y no las descarta.
    const parentNet = gap.parentNetSeconds ?? full
    if (parentNet >= BACHE_MIN_SECONDS) continue
    // Period undefined = caller did not compute periods (legacy shape):
    // the gap keeps the historical behavior (counts as in-period net).
    // Explicit null = starts outside both excess periods: NET seconds
    // (full − tolerance) count as free time but feed no bucket (listed in
    // the modal's fuera-de-período section instead). NOT justifiable.
    const net = excessContributionSeconds(full, floor)
    // Paridad de conteo con el audit del modal: el aporte que redondea a
    // "0 min" no se lista como fila, así que no cuenta como pausa (sus
    // segundos netos igual suman al término: 0 min visibles).
    if (bacheMinutes(net) > 0) excessCount += 1
    if (gap.period === null) {
      offPeriodSeconds += net
      seconds += net
    } else {
      excessNetSeconds += net
      seconds += net
    }
  }
  return { count: excessCount + bacheCount, excessCount, bacheCount, seconds, bacheSeconds, excessNetSeconds, offPeriodSeconds }
}

/**
 * Display parts of the "libres" breakdown (regla exacta 2026-09-24):
 * `["51 min baches", "40 min exceso", "13 min fuera de período"]`. Only terms
 * > 0 are listed (empty when everything is 0 — the caller then renders the
 * bare total). Every term is rebuildable from the modal detail: baches from
 * the bache windows, exceso from the buckets, fuera de período from its
 * dedicated section (all NET of tolerance — the per-row "X − Y tol. = Z"
 * discount never appears as a lump). Shared by the platform header
 * (`MemberTimeline`) and the planilla header (`TaskSheetDetail`) so both
 * surfaces tell the same story (parity R9.1).
 */
export function libresBreakdownParts(
  split: Pick<SheetPauseTotals, "bacheSeconds" | "excessNetSeconds" | "offPeriodSeconds">,
): string[] {
  const parts: string[] = []
  if (split.bacheSeconds > 0) {
    parts.push(`${formatBacheMinutes(split.bacheSeconds)} ${bacheMinutes(split.bacheSeconds) === 1 ? "bache" : "baches"}`)
  }
  if (split.excessNetSeconds > 0) parts.push(`${formatBacheMinutes(split.excessNetSeconds)} exceso`)
  if (split.offPeriodSeconds > 0) parts.push(`${formatBacheMinutes(split.offPeriodSeconds)} fuera de período`)
  return parts
}

/**
 * % activo del header (2026-09-25): `trabajo / (trabajo + libres PENDIENTES)`.
 *
 * El denominador es EXACTAMENTE el "pendientes" que cierra el header/footer
 * (`pendingCountedSeconds` del modelo de pausas), NO `totals.gapSeconds`:
 * - los justificados no penalizan (no entran al numerador ni al denominador);
 * - los micro-huecos bajo la tolerancia de la vista tampoco cuentan (el modelo
 *   los ignora, igual que en las "libres").
 *
 * Antes el header usaba `totals.activePct = trabajo / (trabajo + Σ gapSeconds)`,
 * que sumaba TODOS los huecos (micro incluidos): el mismo día mostraba
 * "1 h 31 min libres" y un % calculado con 2 h 27 min de inactividad. Fuente
 * única: lo consume `MemberTimeline`; los builders de timeline exponen el ratio
 * legacy en `totals.activePct` solo por compatibilidad.
 */
export function activePctOfPending(workSeconds: number, pendingCountedSeconds: number): number {
  const work = Math.max(0, Number.isFinite(workSeconds) ? workSeconds : 0)
  const pending = Math.max(0, Number.isFinite(pendingCountedSeconds) ? pendingCountedSeconds : 0)
  const total = work + pending
  return total === 0 ? 100 : Math.round((work / total) * 100)
}

/**
 * Pendiente neto de UN día de planilla (regla exacta 2026-09-24, punto 5 +
 * cierre del residual de `/tasks/[id]` 2026-09-25): `libres = baches
 * pendientes + exceso pendiente + fuera de período`.
 *
 * - `justifiedBacheSeconds`: minutos por ventana ya cargados (pintado azul,
 *   0 queries nuevas) — se capea al término baches.
 * - `justifiedExcessSeconds`: exceso justificado por período (anclaje propio
 *   083, `excess_date` + `excess_period`) — se capea al término exceso neto.
 *   El caller lo agrega desde UNA lectura acotada al rango (`getActiveExcess-
 *   ForRange` filtrada a la tarea, o `listActiveExcessForTaskMember` por
 *   miembro expandido); sin buckets a mano el cap por `excessNetSeconds` es
 *   exacto mientras el apilado respete el clamp O2 (`min(pedido, bucket)` en
 *   escritura) y evita pendientes negativos ante datos rancios.
 * - Fuera de período: NO justificable (sin bucket), queda íntegro.
 *
 * Puro y client-safe: lo comparten `TaskSheetDetail` (planilla) y los tests
 * sin BD. Paridad con `MemberTimeline` (plataforma), que aplica la misma
 * fórmula con `split.justifiedSeconds` + prop `justifiedExcessSeconds`.
 */
export function pendingTaskDayLibres(
  counted: Pick<SheetPauseTotals, "bacheSeconds" | "excessNetSeconds" | "offPeriodSeconds">,
  justifiedBacheSeconds: number,
  justifiedExcessSeconds: number,
): {
  pendingBacheSeconds: number
  pendingExcessSeconds: number
  pendingLibresSeconds: number
  justifiedBacheSeconds: number
  justifiedExcessSeconds: number
  justifiedTotalSeconds: number
} {
  const bache = Math.max(0, counted.bacheSeconds)
  const excessNet = Math.max(0, counted.excessNetSeconds)
  const offPeriod = Math.max(0, counted.offPeriodSeconds)
  const justifiedBacheClamped = Math.max(
    0,
    Math.min(Number.isFinite(justifiedBacheSeconds) ? justifiedBacheSeconds : 0, bache),
  )
  const justifiedExcessClamped = Math.max(
    0,
    Math.min(Number.isFinite(justifiedExcessSeconds) ? justifiedExcessSeconds : 0, excessNet),
  )
  const pendingBacheSeconds = Math.max(0, bache - justifiedBacheClamped)
  const pendingExcessSeconds = Math.max(0, excessNet - justifiedExcessClamped)
  return {
    pendingBacheSeconds,
    pendingExcessSeconds,
    pendingLibresSeconds: pendingBacheSeconds + pendingExcessSeconds + offPeriod,
    justifiedBacheSeconds: justifiedBacheClamped,
    justifiedExcessSeconds: justifiedExcessClamped,
    justifiedTotalSeconds: justifiedBacheClamped + justifiedExcessClamped,
  }
}

/**
 * Complemento de las pausas excluidas (almuerzo con gracia 12:55–14:05 +
 * breaks fijos 11:00–11:15 / 16:00–16:15) dentro de [fromSec, toSec]: los
 * tramos netos donde corre el modelo de exceso.
 *
 * FUENTE ÚNICA del walk (rework-baches T4.2): `splitGapByWindows`
 * (lib/domain/seguimiento.ts) lo importa en vez de repetirlo, así el exceso y
 * el splitter canónico parten EXACTAMENTE por los mismos tramos. Mismas
 * ventanas (definidas en ESTE archivo), borde no cuenta.
 */
export function netRangesAfterPausesSec(
  fromSec: number,
  toSec: number,
): Array<{ startSec: number; endSec: number }> {
  if (!Number.isFinite(fromSec) || !Number.isFinite(toSec) || !(toSec > fromSec)) return []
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
  return ranges
}

/**
 * Exceso por período del modelo "bache overtime in-tarea" (2026-09-30) —
 * FUENTE ÚNICA del aporte de un tramo cortito, para planilla Y plataforma:
 * cada tramo contribuye sus segundos NETOS COMPLETOS. La tolerancia M NO se
 * resta en el aporte: es solo el PISO de clasificación del hueco padre
 * (`G <= M` es transición normal; `M < G < 600` es cortito y aporta `G`). El
 * caller pre-clasifica (intra `net - M`, inter/platform `M < G < 600`), así
 * que acá se conserva el walk de pausas por tramo
 * (`netRangesAfterPausesSec`), la partición por período y la suma sin tope.
 * Devuelve SIEMPRE ambos períodos.
 */
export function accumulateFullExcessByPeriod(pieces: readonly ExcessPiece[]): ExcessBucket[] {
  const totals: Record<ExcessPeriod, number> = { morning: 0, afternoon: 0 }
  for (const piece of pieces) {
    for (const range of netRangesAfterPausesSec(piece.fromSec, piece.toSec)) {
      for (const period of EXCESS_PERIODS_SEC) {
        const startSec = Math.max(range.startSec, period.startSec)
        const endSec = Math.min(range.endSec, period.endSec)
        const pieceSeconds = endSec - startSec
        if (pieceSeconds <= 0) continue
        totals[period.period] += pieceSeconds
      }
    }
  }
  return EXCESS_PERIODS_SEC.map((period) => ({
    period: period.period,
    excessSeconds: totals[period.period],
  }))
}

/**
 * Tramos netos (post-pausas y post-reuniones) de un hueco en SEGUNDOS DEL DÍA
 * ART — fuente ÚNICA del walk para el modelo de exceso (rework-baches T6.4):
 * la comparten el overview, el diálogo y el writer de planilla, así la
 * extracción no puede divergir entre superficies. El tramo de pausa no aporta
 * y el solape de reunión se descuenta POR PIEZA (nunca sobre el wall).
 */
export function netRangesOfGapSec(
  fromSec: number,
  toSec: number,
  busy: readonly MeetingBusyInterval[] = [],
): ExcessPiece[] {
  const out: ExcessPiece[] = []
  for (const range of netRangesAfterPausesSec(fromSec, toSec)) {
    out.push(...subtractBusyRanges(range.startSec, range.endSec, busy))
  }
  return out
}

/**
 * Un hueco crudo con su neto efectivo y sus tramos netos YA calculados
 * (`netRangesOfGapSec`) — la unidad de entrada del acumulador por (miembro,
 * fecha).
 */
export type ExcessGapRange = {
  /** Inicio del hueco en segundos del día ART. */
  fromSec: number
  /** Fin del hueco en segundos del día ART. */
  toSec: number
  /** Neto efectivo del hueco (mismos segundos que el bache del overview). */
  netSeconds: number
  /** Tramos netos post-pausas/post-reuniones (`netRangesOfGapSec`). */
  ranges: readonly ExcessPiece[]
  /**
   * Ya viene neto de tolerancia (remanente intra `net − M`): no se le vuelve
   * a aplicar el piso M al acumular. Solo lo setea el modelo intra.
   */
  alreadyNetted?: boolean
}

/**
 * Opciones del acumulador cortito (modelo bache-overtime-in-tarea 2026-09-30).
 */
export type CortitoAccumulateOptions = {
  /**
   * ¿La ventana [fromSec, toSec] del hueco pisa trabajo de OTRA iniciativa (o
   * la ventana de un intra-bache padre, R4)? Un hueco cubierto es un switch:
   * no aporta exceso.
   */
  isCovered?: (memberId: string, date: string, fromSec: number, toSec: number) => boolean
  /**
   * Piso M para huecos CRUDOS (`netSeconds` = tamaño del hueco G): con un M
   * válido, `G <= M` es transición normal (no aporta) y `M < G < 600` es
   * cortito que aporta `G` COMPLETO. Lo pasa el path de PLATAFORMA (sus huecos
   * vienen sin clasificar). El path de PLANILLA NO lo pasa: pre-clasifica sus
   * rangos en `buildExcessRangesByMemberDate` y su `netSeconds` puede ser un
   * remanente intra `< M` que SÍ aporta (flotarlo de nuevo lo borraría).
   */
  maxToleranceSeconds?: number | null
}

/** Entrada mínima del acumulador cortito: neto del hueco + sus tramos netos. */
export type CortitoGapInput = {
  netSeconds: number
  ranges: readonly ExcessPiece[]
  /** Remanente intra ya neto: no re-aplicar el piso M. */
  alreadyNetted?: boolean
}

/** M válido (> 0 y finito) o null (sin piso) — evita repetir el guard. */
function cortitoFloorSeconds(maxToleranceSeconds: number | null | undefined): number | null {
  return Number.isFinite(maxToleranceSeconds as number) && (maxToleranceSeconds as number) > 0
    ? (maxToleranceSeconds as number)
    : null
}

/**
 * Tramos que aporta un hueco cortito, aplicando las reglas duras: un hueco que
 * ES bache (`netSeconds >= BACHE_MIN_SECONDS`) no aporta (R4.3) y con el piso M
 * un hueco `netSeconds <= M` es transición normal. El aporte de cada tramo es
 * el tramo NETO COMPLETO, SIN restar M. `[]` si el hueco no aporta.
 */
function cortitoRangesOfGap(gap: CortitoGapInput, floorSeconds: number | null): ExcessPiece[] {
  if (!Number.isFinite(gap.netSeconds) || gap.netSeconds >= BACHE_MIN_SECONDS) return []
  if (gap.alreadyNetted !== true && floorSeconds !== null && gap.netSeconds <= floorSeconds) return []
  const ranges: ExcessPiece[] = []
  for (const range of gap.ranges) {
    if (range.toSec > range.fromSec) ranges.push(range)
  }
  return ranges
}

/**
 * Buckets de exceso CORTITO por (miembro, fecha) — FUENTE ÚNICA del acumulador
 * que comparten planilla (`computeSheetExcessBuckets` overview/diálogo, writer
 * T6.4, vista de tarea) y PLATAFORMA (overview, diálogo PM, seguimiento). Aporta
 * los tramos netos COMPLETOS de cada hueco cortito (la tolerancia NO se resta) y
 * solo devuelve los pares con exceso > 0, con ambos períodos (orden mañana →
 * tarde). Ver `CortitoAccumulateOptions` para el piso M y la cobertura.
 */
export function accumulateCortitoBucketsByMemberDate(
  gapsByMemberDate: ReadonlyMap<string, ReadonlyMap<string, readonly ExcessGapRange[]>>,
  options: CortitoAccumulateOptions = {},
): Map<string, Map<string, ExcessBucket[]>> {
  const floorSeconds = cortitoFloorSeconds(options.maxToleranceSeconds)
  const out = new Map<string, Map<string, ExcessBucket[]>>()
  for (const [memberId, byDate] of gapsByMemberDate) {
    for (const [date, gaps] of byDate) {
      const ranges: ExcessPiece[] = []
      for (const gap of gaps) {
        const gapRanges = cortitoRangesOfGap(gap, floorSeconds)
        if (gapRanges.length === 0) continue
        if (options.isCovered?.(memberId, date, gap.fromSec, gap.toSec)) continue
        ranges.push(...gapRanges)
      }
      if (ranges.length === 0) continue
      const buckets = accumulateFullExcessByPeriod(ranges)
      if (!buckets.some((bucket) => bucket.excessSeconds > 0)) continue
      let byDateOut = out.get(memberId)
      if (!byDateOut) {
        byDateOut = new Map()
        out.set(memberId, byDateOut)
      }
      byDateOut.set(date, buckets)
    }
  }
  return out
}

/**
 * Buckets de exceso CORTITO de un SOLO grupo de huecos (`ExcessGapRange`) — la
 * variante sin cobertura cross-iniciativa que consumen los folds de un grupo
 * (tarea de planilla, día de plataforma). Mismo piso M y mismos gates que
 * `accumulateCortitoBucketsByMemberDate`; `maxToleranceSeconds` es el piso M
 * del hueco crudo (ver `CortitoAccumulateOptions`). Devuelve `[]` sin aporte.
 */
export function accumulateCortitoBucketsForGaps(
  gaps: readonly CortitoGapInput[],
  maxToleranceSeconds?: number | null,
): ExcessBucket[] {
  const floorSeconds = cortitoFloorSeconds(maxToleranceSeconds)
  const ranges: ExcessPiece[] = []
  for (const gap of gaps) ranges.push(...cortitoRangesOfGap(gap, floorSeconds))
  if (ranges.length === 0) return []
  const buckets = accumulateFullExcessByPeriod(ranges)
  return buckets.some((bucket) => bucket.excessSeconds > 0) ? buckets : []
}

/**
 * Segundos de exceso justificables de un período (O2): `min(wall, bucket)`.
 * `wallMinutes` es lo que pidió el slider; `bucketSeconds` el exceso acumulado
 * del período. Como el bucket dejó de estar capeado (2026-11-19), este clamp
 * es lo único que evita justificar más que el exceso real.
 */
export function clampedExcessJustificationSeconds(wallMinutes: number, bucketSeconds: number): number {
  if (!Number.isFinite(wallMinutes) || !Number.isFinite(bucketSeconds)) return 0
  return Math.max(0, Math.min(Math.round(wallMinutes * 60), Math.max(0, bucketSeconds)))
}

// ---------------------------------------------------------------------------
// Canonical pause split (single source for header, footer and dialogs)
// ---------------------------------------------------------------------------
//
// POR QUÉ EXISTE (fix 2026-09-25, causa raíz del "header 60 vs filas 66"):
// el header partía los "libres" de un día en pendiente/justificado con DOS
// sumatorias incompatibles: el motor de pausas descartaba el tramo sub-10-min
// de una ventana justificada y el split de justificados le restaba igual sus
// minutos. Resultado: el término bache quedaba sobre-descontado (una ventana de
// 25' netos partida por una pausa en 19' + 6' restaba 25' de un bruto de 45',
// dejando 20' en vez de 26') y el header no se podía reconstruir desde el modal.
//
// Este motor es el ÚNICO lugar que parte el modelo de pausas de un día: recorre
// los gaps UNA vez, clasifica cada tramo exactamente como `countCountedPauses`
// (unidad TRAMO 2026-09-28: bache solo si el tramo llega a 10 min, mismo
// filtro que lista el modal) y atribuye segundos justificados solo a tramos
// bache. `MemberTimeline` (header + footer del modal) y el header de planilla
// lo consumen, así el mismo (persona, día) no puede divergir por superficie.

/** One gap in the canonical pause-model shape. */
export type PauseSplitGap = {
  seconds: number
  covered?: boolean
  period?: ExcessPeriod | null
  parentNetSeconds?: number
  /** Bordes del hueco PADRE (identidad estable): tramos del mismo hueco lo comparten. */
  parentKey?: string | null
  /**
   * Stored/derived justified minutes of THIS gap's own window. Bache windows
   * carry the minutes-aware value; absent => fall back to the `justified`
   * boolean (full-window) used by timelines without minute granularity.
   */
  justifiedMinutes?: number | null
  /** Boolean full-window justification (timeline without minutes-aware data). */
  justified?: boolean | null
  /**
   * La tolerancia M ya fue restada del `seconds` (remanente intra `net − M`
   * de la timeline unificada, baches-overtime-in-tarea 2026-09-30): NO se
   * vuelve a aplicar el piso de tolerancia. Un remanente de 138 s con M=180
   * es un cortito (no un micro ignorado), el mismo veredicto que el header de
   * planilla (`intraCountedPauseInputs.alreadyNetted`). Default `false`.
   */
  alreadyNetted?: boolean
}

/** Canonical split of a day's pause model (pending + justified per category). */
export type PauseSplitTotals = {
  /** Same aggregate `countCountedPauses` produces (bache/exceso/fuera counts). */
  counted: SheetPauseTotals
  /** Justified seconds of gaps classified as baches by their own seconds (never excess/micro). */
  justifiedBacheSeconds: number
  /** Exceso justificado, clamped to the excess term (never negative pending). */
  justifiedExcessSeconds: number
  /** Baches pendientes = bacheSeconds − justifiedBacheSeconds (≥ 0). */
  pendingBacheSeconds: number
  /** Exceso neto pendiente = excessNetSeconds − justifiedExcess (≥ 0). */
  pendingExcessSeconds: number
  /** Fuera de período (no justificable) — íntegro. */
  offPeriodSeconds: number
  /** Total pendiente = bache + exceso + fuera. */
  pendingCountedSeconds: number
  /** Total justificado = bache ventana + exceso período. */
  justifiedTotalSeconds: number
  hasJustified: boolean
  /** Gaps counted as baches whose justified contribution covers them fully. */
  bacheJustifiedCount: number
}

/** Justified seconds of ONE gap: minutes-aware when present, boolean fallback. */
function justifiedSecondsOfGap(gap: PauseSplitGap): number {
  const full = Math.max(0, gap.seconds)
  if (typeof gap.justifiedMinutes === "number" && Number.isFinite(gap.justifiedMinutes)) {
    return Math.min(full, Math.max(0, Math.round(gap.justifiedMinutes * 60)))
  }
  return gap.justified === true ? full : 0
}

/**
 * Justified seconds attributable to gaps the classifier counts as BACHES.
 * Unidad TRAMO (2026-09-28, header == modal): un tramo aporta sus segundos
 * justificados solo si ÉL clasifica bache (>= 10 min, el mismo filtro que
 * lista las ventanas del modal). El tramo sub-10 de un padre bache no entra
 * al término bache (ni al justificado suyo): justificarlo igual
 * sobre-descontaría el pendiente frente a las filas listadas. Excluye
 * cubiertos. Compartido por `summarizePauseSplit` y el header de planilla
 * (que lo computa por miembro/día desde los detalles servidos).
 */
export function justifiedBacheSecondsOf(
  gaps: readonly PauseSplitGap[],
  maxToleranceSeconds: number,
): number {
  const tolerance = Number.isFinite(maxToleranceSeconds) ? Math.max(0, maxToleranceSeconds) : 0
  let justified = 0
  for (const gap of gaps) {
    if (gap.covered === true) continue
    const full = Math.max(0, gap.seconds)
    // Mismo piso que `countCountedPauses`: el remanente intra ya viene neto
    // (`net − M`), así que no puede volver a pasar por el piso de tolerancia.
    // Sin esto, un remanente de 420 s con M = 180 entraría por el mismo lado
    // que su hermano, pero un remanente bajo M quedaría filtrado por el piso
    // dos veces en el descuento (una en el conteo, otra acá).
    const floor = gap.alreadyNetted === true ? 0 : tolerance
    if (classifyPieceSeconds(full, floor) !== "bache") continue
    justified += justifiedSecondsOfGap(gap)
  }
  return justified
}

/**
 * Split canónico del modelo de pausas de un día. `counted` se computa con el
 * MISMO clasificador que `countCountedPauses` (unidad tramo 2026-09-28); el
 * split de justificados toca solo los tramos que clasifican bache por sus
 * propios segundos, así `pendingCountedSeconds` es siempre reconstruible
 * desde las ventanas + buckets listados (invariante fijada por tests).
 */
export function summarizePauseSplit(
  gaps: readonly PauseSplitGap[],
  maxToleranceSeconds: number,
  justifiedExcessSeconds = 0,
): PauseSplitTotals {
  const tolerance = Number.isFinite(maxToleranceSeconds) ? Math.max(0, maxToleranceSeconds) : 0
  const counted = countCountedPauses(
    gaps.map((gap) => ({
      seconds: gap.seconds,
      covered: gap.covered,
      period: gap.period,
      ...(gap.parentNetSeconds !== undefined ? { parentNetSeconds: gap.parentNetSeconds } : null),
      ...(gap.parentKey !== undefined ? { parentKey: gap.parentKey } : null),
      ...(gap.alreadyNetted !== undefined ? { alreadyNetted: gap.alreadyNetted } : null),
    })),
    tolerance,
  )
  let justifiedBacheSeconds = 0
  let bacheJustifiedCount = 0
  for (const gap of gaps) {
    if (gap.covered === true) continue
    // Unidad TRAMO: un tramo aporta justificado solo si ÉL clasifica bache
    // (misma regla que `justifiedBacheSecondsOf` y que el contado) — con el
    // MISMO piso: el remanente intra ya viene neto (`net − M`), así que no
    // puede re-aplicar la tolerancia. Con M > 600 s, un remanente de 600 s
    // cuenta como bache en el contado pero se perdía en el descuento.
    const full = Math.max(0, gap.seconds)
    const floor = gap.alreadyNetted === true ? 0 : tolerance
    if (classifyPieceSeconds(full, floor) !== "bache") continue
    const justified = justifiedSecondsOfGap(gap)
    if (justified <= 0) continue
    justifiedBacheSeconds += justified
    if (justified >= full) bacheJustifiedCount += 1
  }
  const excessNet = counted.excessNetSeconds
  const offPeriodSeconds = counted.offPeriodSeconds
  const justifiedExcessClamped = Math.max(
    0,
    Math.min(Number.isFinite(justifiedExcessSeconds) ? justifiedExcessSeconds : 0, excessNet),
  )
  const pendingBacheSeconds = Math.max(0, counted.bacheSeconds - justifiedBacheSeconds)
  const pendingExcessSeconds = Math.max(0, excessNet - justifiedExcessClamped)
  return {
    counted,
    justifiedBacheSeconds,
    justifiedExcessSeconds: justifiedExcessClamped,
    pendingBacheSeconds,
    pendingExcessSeconds,
    offPeriodSeconds,
    pendingCountedSeconds: pendingBacheSeconds + pendingExcessSeconds + offPeriodSeconds,
    justifiedTotalSeconds: justifiedBacheSeconds + justifiedExcessClamped,
    hasJustified: justifiedBacheSeconds > 0 || justifiedExcessClamped > 0,
    bacheJustifiedCount,
  }
}
