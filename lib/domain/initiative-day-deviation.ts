/**
 * Desvío por usuario vs promedio del día (2026-09-24, pedido de usuario).
 *
 * Feedback visual para el supervisor: de un vistazo se ve quién viene mal
 * respecto del promedio DEL DÍA EN VISTA (el MISMO `InitiativeDayHeader` que
 * pinta el encabezado — 0 queries nuevas, 0 agregación histórica).
 *
 * Puro y client-safe (sin BD ni node:fs): la vista deriva los flags de los
 * números YA cargados (`row.stats` + `header`) con `classifyDeviation`, y los
 * pinta con el MISMO componente para planilla y plataforma, supervisor y PM
 * (paridad por construcción — solo visual, sin cambio de permisos).
 *
 * UMBRALES (propuesta inicial, a validar por el usuario):
 * - Tareas por DEBAJO del promedio → aviso:
 *   ratio < 0.90 = "mild" (levemente por debajo, ámbar),
 *   ratio < 0.70 = "severe" (muy por debajo, rojo).
 * - Tiempo por tarea por ENCIMA del promedio → aviso:
 *   ratio > 1.10 = "mild" (levemente lento, ámbar),
 *   ratio > 1.50 = "severe" (muy lento, rojo).
 * - Bache por ENCIMA del promedio → aviso:
 *   ratio > 1.10 = "mild" (levemente alto, ámbar),
 *   ratio > 1.50 = "severe" (muy alto, rojo).
 * Hacer bien (por encima en tareas, por debajo en tiempos/baches) NUNCA
 * avisa. Bordes exactos (0.90, 0.70, 1.10, 1.50) pertenecen al nivel
 * inferior: solo el cruce estricto avisa (sin ruido por redondeo).
 * Promedio 0/null (día vacío o sin tareas) → sin badges, nunca NaN/throw.
 *
 * GUARD ANTI-FALSO-POSITIVO POR REDONDEO (2026-09-24, bug "Ritmo lento" con
 * ritmo idéntico): la comparación exacta en segundos puede cruzar un umbral
 * (ej. 130 s vs 115 s → ratio 113% > 110%) mientras la UI muestra el MISMO
 * minuto en ambos lados ("2 min por tarea vs 2 min promedio"). El badge
 * contradice lo que el usuario lee. Por eso las métricas de TIEMPO
 * (`taskTime`, `bache`) solo avisan cuando los minutos MOSTRADOS difieren:
 * `taskTime` se muestra con `formatDuration` (floor) y `bache` con
 * `formatBacheMinutes`/`bacheMinutes` (round) — si ambos redondean al mismo
 * minuto con SU formatter de display, no hay badge aunque el ratio exacto
 * cruce el umbral. Las `tareas` son conteos enteros con display exacto y no
 * llevan guard (donde no hay redondeo no hay falso positivo).
 */

import { bacheMinutes } from "./baches"
import type { InitiativeDayHeader } from "./initiative-day-header"

/** Nivel de desvío de UNA métrica (null = dentro del promedio, sin badge). */
export type DeviationSeverity = "mild" | "severe"

/** Las 3 métricas comparadas contra el promedio del día. */
export type DeviationKind = "tasks" | "taskTime" | "bache"

/** Un flag por métrica (null = ok). */
export type DeviationFlags = Record<DeviationKind, DeviationSeverity | null>

/** Tareas: < 90% del promedio = leve, < 70% = grave. */
export const TASKS_MILD_BELOW_RATIO = 0.9
export const TASKS_SEVERE_BELOW_RATIO = 0.7

/** Tiempo por tarea: > 110% del promedio = leve, > 150% = grave. */
export const TASK_TIME_MILD_ABOVE_RATIO = 1.1
export const TASK_TIME_SEVERE_ABOVE_RATIO = 1.5

/** Bache: > 110% del promedio = leve, > 150% = grave. */
export const BACHE_MILD_ABOVE_RATIO = 1.1
export const BACHE_SEVERE_ABOVE_RATIO = 1.5

/** Mínimo que la clasificación necesita del usuario (igual que el header). */
export type DayDeviationUserStat = {
  tareas: number
  promedio: number | null
  baches: number
}

/** Por debajo del promedio: ratio < severe → severe, < mild → mild. */
function classifyBelow(value: number, avg: number, mildRatio: number, severeRatio: number): DeviationSeverity | null {
  if (!Number.isFinite(value) || !Number.isFinite(avg) || avg <= 0) return null
  const ratio = Math.max(0, value) / avg
  if (ratio < severeRatio) return "severe"
  if (ratio < mildRatio) return "mild"
  return null
}

/** Por encima del promedio: ratio > severe → severe, > mild → mild. */
function classifyAbove(value: number, avg: number, mildRatio: number, severeRatio: number): DeviationSeverity | null {
  if (!Number.isFinite(value) || !Number.isFinite(avg) || avg <= 0) return null
  const ratio = Math.max(0, value) / avg
  if (ratio > severeRatio) return "severe"
  if (ratio > mildRatio) return "mild"
  return null
}

/**
 * Minutos MOSTRADOS de un tiempo por tarea (espejo de `formatDuration` en
 * `seguimiento/format.ts`: floor sobre segundos redondeados; < 60 s se
 * muestra en segundos y nunca colapsa minutos). Solo se usa para el guard:
 * la clasificación sigue siendo por ratio exacto.
 */
function shownTaskTimeMinutes(seconds: number): number | null {
  if (!Number.isFinite(seconds) || seconds < 60) return null
  return Math.floor(Math.max(0, Math.round(seconds)) / 60)
}

/**
 * Guard ritmo: true = el usuario y el promedio se LEEN igual ("2 min por
 * tarea vs 2 min promedio") → el badge contradiría la UI y se suprime.
 * Sub-60 s (display en segundos, sin colapso) → false (clasifica normal).
 */
function sameTaskTimeMinuteShown(value: number, avg: number): boolean {
  const shownValue = shownTaskTimeMinutes(value)
  const shownAvg = shownTaskTimeMinutes(avg)
  return shownValue !== null && shownAvg !== null && shownValue === shownAvg
}

/**
 * Guard bache: true = mismo minuto canónico (`bacheMinutes`, round — el
 * formatter de display del bache) → sin badge aunque el ratio cruce.
 */
function sameBacheMinuteShown(value: number, avg: number): boolean {
  if (!Number.isFinite(value) || !Number.isFinite(avg)) return false
  return bacheMinutes(Math.max(0, value)) === bacheMinutes(Math.max(0, avg))
}

/**
 * Clasifica el desvío de UN usuario contra el promedio del día:
 * - `tasks`: tareas por debajo del promedio (menos producción).
 * - `taskTime`: tiempo por tarea por encima del promedio (ritmo lento;
 *   null cuando el usuario o el día no tienen promedio).
 * - `bache`: bache por encima del promedio (mucho tiempo sin entregar).
 * Nunca throw: promedios 0/null → flags en null.
 *
 * Guard de display (ver header del archivo): los tiempos solo avisan cuando
 * el minuto MOSTRADO difiere del promedio (mismo minuto → null aunque el
 * ratio exacto cruce el umbral).
 */
export function classifyDeviation(
  user: Readonly<DayDeviationUserStat>,
  header: Readonly<InitiativeDayHeader>,
): DeviationFlags {
  return {
    tasks: classifyBelow(
      user.tareas,
      header.avgTareasPorUsuario,
      TASKS_MILD_BELOW_RATIO,
      TASKS_SEVERE_BELOW_RATIO,
    ),
    taskTime:
      user.promedio === null || header.avgTareaSeconds === null
        ? null
        : sameTaskTimeMinuteShown(user.promedio, header.avgTareaSeconds)
          ? null
          : classifyAbove(
              user.promedio,
              header.avgTareaSeconds,
              TASK_TIME_MILD_ABOVE_RATIO,
              TASK_TIME_SEVERE_ABOVE_RATIO,
            ),
    bache:
      sameBacheMinuteShown(user.baches, header.avgBacheSeconds)
        ? null
        : classifyAbove(
            user.baches,
            header.avgBacheSeconds,
            BACHE_MILD_ABOVE_RATIO,
            BACHE_SEVERE_ABOVE_RATIO,
          ),
  }
}

/** True cuando al menos una métrica se desvía (hay algo que pintar). */
export function hasDeviation(flags: Readonly<DeviationFlags>): boolean {
  return flags.tasks !== null || flags.taskTime !== null || flags.bache !== null
}
