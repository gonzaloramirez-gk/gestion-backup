/**
 * Reglas de negocio de baches. Viven en dominio para que UI, service y
 * sync compartan los mismos números sin arrastrar node:fs al cliente.
 *
 * Definición (tarea-y-espera 2026-09-14, supera a 2026-08-25 y a
 * baches-unificados; regla flexible 2026-09-16): un bache es AL MENOS 10
 * minutos de EITHER:
 * - la propia tarea con net >=10 min (duración menos overlap de almuerzo
 *   vía splitGapByWindows): "si una tarea misma tiene duración +10 min ya es
 *   un bache";
 * - la espera neta >=10 min hasta la siguiente tarea: "si luego tarda +10 min
 *   en pasar a otra tarea es bache".
 * Los gaps de 2-3 minutos son ritmo normal, no bache. El almuerzo se excluye
 * del net en la detección (12:55–14:05); el break flexible NO se resta en la
 * detección: vive por-gap en el agregado (`aggregateBachesOverview`).
 *
 * Fuente ÚNICA del piso: `BACHE_MIN_SECONDS = 600`. El parámetro canónico en
 * todos los builders es `thresholdSeconds` (segundos, default 600) —
 * `thresholdMin`/`thresholdMinutes` están deprecados (dividir/multiplicar por
 * 60 en el borde, nunca en el cálculo).
 */
export const BACHE_MIN_MINUTES = 10
export const BACHE_MIN_SECONDS = BACHE_MIN_MINUTES * 60

/**
 * Umbral FIJO para notificaciones de gaps (15 min). NO usa
 * task.gapThresholdSeconds (que es el umbral visual por tarea): la señal de
 * bache largo es una regla de negocio propia de la notificación. Vive en
 * dominio (puro, sin node:fs) para que `lib/services/seguimiento.ts` lo
 * importe sin crear un ciclo con `lib/services/task-sheets.ts` (ese ciclo +
 * `require` diferido rompía el chunk SSR de prod: `loadSupabaseWorkByPersonByDates
 * is not a function`, hotfix 2026-09-17).
 */
export const NOTIFICATION_GAP_THRESHOLD_SECONDS = 15 * 60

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
 * Umbral de bache INTRA-tarea (spec del usuario 2026-09): una fila cuya
 * ventana Init→Finish efectiva supera esto es anómala — la tarea típica
 * dura 1-4 min, y con dos timestamps no se distingue "tarea pesada" de
 * "dejó la compu", así que el piso alto hace la anomalía evidente. Vale
 * para CUALQUIER iniciativa (umbral fijo, no el gap_threshold por tarea).
 */
export const INTRA_TASK_BACHE_MIN_SECONDS = 15 * 60

/**
 * Umbral de Slack para baches CERRADOS (los que llegan con el sync, cuando
 * la fila aterriza en el server): cualquier tipo > 25 min → DM al supervisor.
 * El copy distingue el tipo: "en una misma tarea" (intra) vs "entre tareas"
 * (inter). Los < 25 min siguen solo en la campanita in-app (≥ 15 min).
 *
 * NOTA (spec 2026-09): NO existe aviso en tiempo real ni re-aviso cada 5 min
 * — con timestamps de inicio/fin por fila, la "tarea abierta" es invisible
 * hasta que se envía, así que la inactividad de una misma tarea solo se
 * computa y notifica UNA vez, al sync. El modelo de re-avisos en vivo se
 * retiró: no era medible con el origen de datos.
 */
export const SLACK_BACHE_MIN_SECONDS = 25 * 60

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
  "en-tarea": "En tarea: pausa dentro de una tarea abierta ≥10min (neto, sin almuerzo)",
  "entre-tareas": "Entre tareas: espera hasta la próxima ≥10min",
}

/** kind canónico self|gap → origen visible (self = en-tarea, gap = entre-tareas). */
export function bacheOriginOfKind(kind: "self" | "gap"): BacheOrigin {
  return kind === "self" ? "en-tarea" : "entre-tareas"
}

// ---------------------------------------------------------------------------
// Motivo del corte lunch (regla flexible 2026-09-16)
//
// El splitter parte un bache en piezas netas cuando cruza la pausa excluida
// (almuerzo 12:55–14:05). Los breaks fijos de la spec 2026-09-14 se
// eliminaron: el break flexible (11:00–13:00 / 16:00–17:00, primeros 15 min
// por-gap en el agregado) NO corta piezas ni se etiqueta como corte — se
// muestra con badge propio en el ítem.
// Fuente ÚNICA de motivos + copy para timeline, diálogo, baches-view y PM.
// ---------------------------------------------------------------------------

/** Motivo de una ventana excluida que parte un bache en piezas netas. */
export type PauseCutReason = "lunch"

/** Ventana legible por motivo (misma numeración que el splitter, sin cambios). */
export const PAUSE_CUT_WINDOW_LABEL: Record<PauseCutReason, string> = {
  lunch: "almuerzo 12:55–14:05",
}

/** Orden canónico para etiquetas estables (un solo motivo vigente). */
const PAUSE_CUT_ORDER: Record<PauseCutReason, number> = {
  lunch: 1,
}

/** Deduplica + ordena motivos para etiquetas estables. */
export function sortedPauseCutReasons(reasons: readonly PauseCutReason[]): PauseCutReason[] {
  return [...new Set(reasons)].sort((a, b) => PAUSE_CUT_ORDER[a] - PAUSE_CUT_ORDER[b])
}

/**
 * Sustantivo de la exclusión para "Excluye … (X no contados)":
 * "almuerzo 12:55–14:05".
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

/** Etiqueta por tramo neto: "neto, almuerzo 12:55–14:05 excluido". */
export function pauseCutPieceLabel(reasons: readonly PauseCutReason[]): string {
  return `neto, ${pauseCutExclusionText(reasons)}`
}

/** Variante para esperas: "pausa neta, almuerzo 12:55–14:05 excluido". */
export function pauseCutGapLabel(reasons: readonly PauseCutReason[]): string {
  return `pausa neta, ${pauseCutExclusionText(reasons)}`
}

/**
 * Badge del bache cortado: "corta en almuerzo" con el único motivo vigente,
 * genérico sin motivos. El break flexible NO corta piezas: va con badge
 * propio en el ítem, nunca como corte.
 */
export function pauseCutHeaderLabel(reasons: readonly PauseCutReason[]): string {
  const sorted = sortedPauseCutReasons(reasons)
  if (sorted.length === 1) {
    if (sorted[0] === "lunch") return "corta en almuerzo"
    return `corta en ${PAUSE_CUT_WINDOW_LABEL[sorted[0] as PauseCutReason]}`
  }
  return "corta en pausa (almuerzo)"
}

// ---------------------------------------------------------------------------
// Break flexible (regla del usuario 2026-09-16, reemplaza a los breaks fijos)
//
// En dos franjas amplias, los primeros 15 min de inactividad no cuentan, UNA
// sola vez por franja, por persona, por día y por tarea:
// - mañana 11:00–13:00 ART, tarde 16:00–17:00 ART.
// - permitido: 900 s por ventana.
// - los baches de menos de 10 min (600 s) no existen para la regla y NO la
//   consumen (el umbral de bache del sistema sigue en ≥10 min neto).
// - el PRIMER bache con neto ≥10 min que solape la ventana consume el
//   permitido: auto = min(900, segundos-en-ventana-netos). Si dura 10–15 min
//   va entero a break; si dura más, 15 van a break y el resto sigue bache
//   (ej: 11:30→12:00 = 15 break + 15 bache).
// - el almuerzo 12:55–14:05 se sigue restando primero: el tramo de almuerzo
//   dentro de la ventana NO cuenta para el permitido.
//
// Fuente ÚNICA: la consume `aggregateBachesOverview` por-gap (una vez por
// ventana). La detección (splitter/gaps) queda lunch-only: el break flexible
// NO resta en la construcción de gaps ni corta piezas.
// ---------------------------------------------------------------------------

/** Ventana horaria en segundos desde medianoche ART. */
export type DayWindowSec = { startSec: number; endSec: number }

/** Franjas flexibles: mañana 11:00–13:00 y tarde 16:00–17:00 ART. */
export const FLEX_BREAK_WINDOWS_SEC: readonly DayWindowSec[] = [
  { startSec: 11 * 3600, endSec: 13 * 3600 },
  { startSec: 16 * 3600, endSec: 17 * 3600 },
]

/** Permitido automático por ventana flexible y etiqueta de cada franja. */
export const FLEX_BREAK_ALLOWANCE_SEC = 15 * 60
export const FLEX_BREAK_WINDOW_LABEL: readonly string[] = ["mañana 11:00–13:00", "tarde 16:00–17:00"]

/**
 * "HH:MM", "HH:MM:SS" o "YYYY-MM-DD HH:MM:SS" (wall-clock ART) → segundos
 * desde medianoche ART; null si no parsea. Acepta los dos formatos que viajan
 * en `BacheItem.from/to` (planilla wall completo, Supabase "HH:MM").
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

/**
 * Segundos netos del ítem dentro de una ventana flexible: overlap del
 * [fromSec, toSec] con la ventana, menos el solape con almuerzo dentro de
 * ese tramo (el almuerzo se resta primero), capeado a ≥0. Puro, sin threshold
 * (el caller decide el piso de 600 s y el tope de 900 s).
 */
export function flexWindowNetOverlapSec(fromSec: number, toSec: number, window: DayWindowSec): number {
  if (!Number.isFinite(fromSec) || !Number.isFinite(toSec) || toSec <= fromSec) return 0
  const overlap = Math.max(0, Math.min(toSec, window.endSec) - Math.max(fromSec, window.startSec))
  if (overlap <= 0) return 0
  const overlapStart = Math.max(fromSec, window.startSec)
  const overlapEnd = Math.min(toSec, window.endSec)
  const lunchOverlap = Math.max(
    0,
    Math.min(overlapEnd, LUNCH_GRACE_END_SEC) - Math.max(overlapStart, LUNCH_GRACE_START_SEC),
  )
  return Math.max(0, overlap - lunchOverlap)
}

/**
 * Ítem mínimo para el permitido flexible (lo implementan `BacheItem` del
 * overview, las ventanas del diálogo PM y las filas del drill-down de
 * seguimiento): los únicos campos que la regla lee y marca. Vive en dominio
 * (client-safe) para que el drill-down client (`member-dialog.tsx`) la reuse
 * sin arrastrar repos de BD al browser.
 */
export type FlexBreakItem = {
  date: string
  from: string
  to: string
  seconds: number
  autoBreak: boolean
  autoBreakSeconds?: number
}

/**
 * Break flexible por-gap (regla del usuario 2026-09-16): por (tarea, fecha)
 * y por ventana flexible, el PRIMER bache con `seconds >= 600` que solape la
 * ventana consume el permitido `min(900, overlap-neto-de-almuerzo)` capeado
 * a `seconds`. Los baches <600 no existen para la regla y NO la consumen.
 * Un ítem puede consumir ambas ventanas si las solapa a las dos (franjas
 * disjuntas); el total por ítem se capea a `seconds`. Puro, testeable sin BD.
 *
 * FUENTE ÚNICA del permitido (no duplicar): la consumen el overview
 * (`aggregateBachesOverview`), el diálogo PM (`getBacheWindowsCore`), el
 * drill-down (`toTaskViews`, por pieza contada) y el writer de stats. El
 * orden de consumo es el orden del array por fecha (los llamadores ordenan
 * cronológico ASC antes).
 *
 * Decisión documentada: el consumo NO mira justificados — el primer bache
 * eligible consume aunque ya esté justificado (ambos descuentan por su vía;
 * cada agregado clampe su neto a ≥0 para no negativizar ese caso raro).
 */
export function applyFlexBreaks<T extends FlexBreakItem>(baches: T[]): void {
  const byDate = new Map<string, T[]>();
  for (const bache of baches) {
    const list = byDate.get(bache.date);
    if (list) list.push(bache);
    else byDate.set(bache.date, [bache]);
  }
  for (const list of byDate.values()) {
    const consumed = new Array<boolean>(FLEX_BREAK_WINDOWS_SEC.length).fill(false);
    for (const bache of list) {
      let granted = 0;
      if (bache.seconds >= BACHE_MIN_SECONDS) {
        const fromSec = parseBacheDaySeconds(bache.from);
        const toSec = parseBacheDaySeconds(bache.to);
        if (fromSec !== null && toSec !== null && toSec > fromSec) {
          for (let w = 0; w < FLEX_BREAK_WINDOWS_SEC.length; w++) {
            if (consumed[w]) continue;
            const window = FLEX_BREAK_WINDOWS_SEC[w];
            if (!window) continue;
            const eligible = Math.min(
              bache.seconds,
              flexWindowNetOverlapSec(fromSec, toSec, window),
            );
            if (eligible <= 0) continue;
            consumed[w] = true;
            granted += Math.min(FLEX_BREAK_ALLOWANCE_SEC, eligible);
          }
          if (granted > bache.seconds) granted = bache.seconds;
        }
      }
      if (granted > 0) {
        bache.autoBreak = true;
        bache.autoBreakSeconds = granted;
      } else {
        bache.autoBreak = false;
        if (bache.autoBreakSeconds !== undefined) delete bache.autoBreakSeconds;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Neto de ventana HH:MM para justificaciones (fix wall-vs-net 2026-09-14,
// lunch-only desde la regla flexible 2026-09-16)
//
// Una justificación ancla a una ventana (fecha, desde, hasta) pero guardaba
// minutos WALL (ej: Juana 11:02→11:44 = 41' wall). La card restaba ese wall
// del total NETO (61' = 1757s + 1916s) y mostraba 41+20; el detalle mostraba
// los nets por ventana (29+32). Dual accounting.
//
// Fuente ÚNICA del neto sin meetings: raw − lunch (12:55–14:05, misma
// numeración que el splitter, sin cambios). Es la misma matemática que
// `splitGapByWindows` para ventanas intradía (el complemento suma igual) sin
// importar `gapDate` (ART fijo, sin DST). Los meetings (busy) NO entran acá a
// propósito: el total del día (`gapSeconds`, que sí los incluye) cape la suma
// como segunda red. El auto-break flexible NO entra acá a propósito: vive
// por-gap en el agregado (`aggregateBachesOverview`), independiente de las
// justificaciones (ambos descuentan del neto por su vía).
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
  const raw = toSec - fromSec
  const lunchOverlap = Math.max(0, Math.min(toSec, LUNCH_GRACE_END_SEC) - Math.max(fromSec, LUNCH_GRACE_START_SEC))
  return Math.max(0, raw - lunchOverlap)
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
// Orden canónico: lunch → meeting → flex. El almuerzo se resta PRIMERO (vía
// `splitGapByWindows` o la fórmula lunch-only); la reunión se resta DESPUÉS
// sobre el neto post-lunch — NUNCA sobre el wall (una reunión dentro del
// almuerzo 12:55–14:05 no descuenta dos veces); el flex corre AL FINAL solo
// sobre sobrevivientes (un gap 100 % cubierto por reunión sale del conteo y
// nunca consume permitido, por el piso de 600 s + el capeo a `seconds`).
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
