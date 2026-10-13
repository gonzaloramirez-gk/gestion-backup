/**
 * Dominio puro del bot de Slack de captchas: render de plantillas, armado del
 * ranking, rotación de mensajes y ventanas horarias ART.
 *
 * Sin dependencias de red ni BD — importable desde el worker y testeable
 * 100% offline. Toda la hora se evalúa en America/Argentina/Buenos_Aires vía
 * los helpers de `lib/domain/date.ts`.
 */
import { toArgHour, toArgMinute, toArgWeekday } from "@/lib/domain/date"

/** Variables de plantilla (clave sin llaves → valor). */
export type CaptchaBotVars = Record<string, string | number>

/** Corte de ranking: temporal de la mañana, cierre del día o sábado. */
export type CaptchaBotRankingCut = "temporal" | "cierre" | "saturday"

export type CaptchaBotTimes = {
  weekdayTemporal: string
  weekdayCierre: string
  saturdayCut: string
}

/** Minutos de gracia para disparar un corte si el tick se atrasó. */
export const RANKING_CUT_GRACE_MINUTES = 15

/**
 * Reemplaza `{clave}` por el valor de `vars`. Las claves desconocidas quedan
 * intactas (el usuario ve que le faltó una variable en vez de un hueco).
 */
export function renderTemplate(body: string, vars: CaptchaBotVars): string {
  return body.replace(/\{(\w+)\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match,
  )
}

/**
 * Índice de plantilla a usar, evitando repetir la inmediatamente anterior.
 * `count <= 1` → 0. Con una sola plantilla siempre devuelve 0.
 */
export function pickTemplateIndex(
  count: number,
  lastIndex: number | null,
  random: () => number = Math.random,
): number {
  if (count <= 1) return 0
  const raw = Math.floor(random() * count)
  const index = Math.min(count - 1, Math.max(0, Number.isFinite(raw) ? raw : 0))
  const last = lastIndex ?? -1
  return index === last ? (index + 1) % count : index
}

/** Bloque del ranking: `1. Nombre — N` por línea, o un texto vacío honesto. */
export function buildRankingLines(
  rows: Array<{ displayName: string; completed: number }>,
  limit = 10,
): string {
  const top = rows.slice(0, Math.max(0, limit))
  if (top.length === 0) return "Sin movimiento hoy."
  return top.map((row, index) => `${index + 1}. ${row.displayName} — ${row.completed}`).join("\n")
}

export type RankingVarsInput = {
  /** Fecha ART (YYYY-MM-DD). */
  fecha: string
  /** Hora ART (HH:MM). */
  hora: string
  /** Filas ya ordenadas por completed desc. */
  rows: Array<{ displayName: string; completed: number }>
}

/** Variables del mensaje de ranking. El total suma TODO el ranking, no solo el top. */
export function buildRankingVars(input: RankingVarsInput): CaptchaBotVars {
  const total = input.rows.reduce((acc, row) => acc + (Number.isFinite(row.completed) ? row.completed : 0), 0)
  return {
    fecha: input.fecha,
    hora: input.hora,
    ranking: buildRankingLines(input.rows),
    total,
    participantes: input.rows.length,
  }
}

export type PendingVarsInput = {
  fecha: string
  hora: string
  pendientes: number
  umbral: number
}

/** Variables del aviso de pendientes. */
export function buildPendingVars(input: PendingVarsInput): CaptchaBotVars {
  return {
    fecha: input.fecha,
    hora: input.hora,
    pendientes: input.pendientes,
    umbral: input.umbral,
  }
}

/**
 * Aviso edge-triggered: DISPARA al cruzar de ≤umbral a >umbral; con el estado
 * ya por encima no repite. `nextAbove` es el nuevo estado a persistir.
 */
export function shouldAlert(
  pending: number,
  threshold: number,
  wasAbove: boolean,
): { alert: boolean; nextAbove: boolean } {
  const above = pending > threshold
  return { alert: above && !wasAbove, nextAbove: above }
}

/**
 * Ventana del poll de pendientes (ART): lun-vie 09:15–17:35, sáb 09:00–13:00,
 * domingo nunca. Lun-vie tiene una franja bloqueada 13:00–14:00 (no se avisa de
 * pendientes en el almuerzo). Límites inclusivos al minuto.
 */
export function isPendingPollWindow(now: Date): boolean {
  const weekday = toArgWeekday(now) // 0 = lunes … 6 = domingo
  const minutes = toArgHour(now) * 60 + toArgMinute(now)
  if (weekday <= 4) {
    // Franja bloqueada lun-vie: nada de avisos entre 13:00 y 14:00.
    if (minutes >= 13 * 60 && minutes < 14 * 60) return false
    return minutes >= 9 * 60 + 15 && minutes <= 17 * 60 + 35
  }
  if (weekday === 5) return minutes >= 9 * 60 && minutes <= 13 * 60
  return false
}

/** Hora ART `HH:MM` de un instante. */
export function artHHMM(now: Date): string {
  const hour = String(toArgHour(now)).padStart(2, "0")
  const minute = String(toArgMinute(now)).padStart(2, "0")
  return `${hour}:${minute}`
}

/** Parsea `HH:MM` (24h) → minutos desde medianoche; null si es inválido. */
export function parseHHMM(value: string): { hour: number; minute: number } | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec((value ?? "").trim())
  if (!match) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null
  return { hour, minute }
}

function withinGrace(now: Date, hhmm: string): boolean {
  const cut = parseHHMM(hhmm)
  if (!cut) return false
  const nowMinutes = toArgHour(now) * 60 + toArgMinute(now)
  const cutMinutes = cut.hour * 60 + cut.minute
  return nowMinutes >= cutMinutes && nowMinutes < cutMinutes + RANKING_CUT_GRACE_MINUTES
}

/**
 * Corte de ranking que corresponde a `now` (ART), o null. Lun-vie: temporal y
 * cierre; sábado: un único corte. Domingo nunca. Se dispara dentro de una
 * ventana de gracia de 15 min para tolerar ticks atrasados; la dedupe por slot
 * en BD evita el doble posteo.
 */
export function rankingCutFor(now: Date, times: CaptchaBotTimes): CaptchaBotRankingCut | null {
  const weekday = toArgWeekday(now)
  if (weekday <= 4) {
    if (withinGrace(now, times.weekdayTemporal)) return "temporal"
    if (withinGrace(now, times.weekdayCierre)) return "cierre"
    return null
  }
  if (weekday === 5 && withinGrace(now, times.saturdayCut)) return "saturday"
  return null
}
