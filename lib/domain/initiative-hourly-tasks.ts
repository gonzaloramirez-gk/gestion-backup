/**
 * Gráfico de área por iniciativa — tareas por franja horaria del turno.
 *
 * Métrica (convención 2026-09, documentada también en el tooltip del chart):
 * por franja, "promedio de tareas por usuario activo":
 *   - 1 tarea = 1 unidad de trabajo, ubicada en la franja donde cae su INICIO
 *     (delivery de plataforma = 1; ventana/fila de planilla = 1).
 *   - Denominador = usuarios activos DEL SCOPE ese día (con >= 1 tarea),
 *     misma convención que `computeInitiativeDayHeader` ("Tareas promedio por
 *     usuario = total / usuarios activos del día").
 *   - Con varios días, promedio por los días CON movimiento del scope (un solo
 *     día => /1). Un scope sin tareas da 0 en todas las franjas. Cada
 *     promedio por franja se redondea hacia arriba al entero siguiente
 *     (Math.ceil: 1.2 -> 2, 2.0 queda 2) para no mostrar decimales.
 *
 * Puro y client-safe (sin BD ni node:fs): recibe las tareas por miembro YA
 * cargadas por el service y devuelve las series listas para el chart. El eje Y
 * queda FIJO vía `yMax` = máximo sobre TODOS los scopes redondeado hacia arriba
 * a múltiplo de 5 (mínimo 5), así cambiar el selector no re-escala.
 */

const HOUR = 3600
const MINUTE = 60

export type InitiativeHourlyBucket = {
  /** Etiqueta exacta de la franja (p. ej. "10–10:30"). */
  label: string
  /** Segundos ART del día donde arranca la franja (inclusive). */
  startSec: number
  /** Segundos ART del día donde termina (exclusive). */
  endSec: number
  /** Minutos disponibles de la franja (puntas parciales: 45′ y 5′). */
  minutes: number
}

/**
 * Franjas del turno (segundos ART del día), de 30 minutos con el inicio del
 * turno anclado en 09:15. Las puntas son parciales: la primera arranca 09:15
 * (45′) y la última termina 17:05 (5′). Una tarea que inicia fuera de las
 * franjas (antes de 09:15 o después de 17:05) no cuenta.
 */
export const INITIATIVE_HOURLY_BUCKETS: readonly InitiativeHourlyBucket[] = [
  { label: "09:15–10", startSec: 9 * HOUR + 15 * MINUTE, endSec: 10 * HOUR, minutes: 45 },
  { label: "10–10:30", startSec: 10 * HOUR, endSec: 10 * HOUR + 30 * MINUTE, minutes: 30 },
  { label: "10:30–11", startSec: 10 * HOUR + 30 * MINUTE, endSec: 11 * HOUR, minutes: 30 },
  { label: "11–11:30", startSec: 11 * HOUR, endSec: 11 * HOUR + 30 * MINUTE, minutes: 30 },
  { label: "11:30–12", startSec: 11 * HOUR + 30 * MINUTE, endSec: 12 * HOUR, minutes: 30 },
  { label: "12–12:30", startSec: 12 * HOUR, endSec: 12 * HOUR + 30 * MINUTE, minutes: 30 },
  { label: "12:30–13", startSec: 12 * HOUR + 30 * MINUTE, endSec: 13 * HOUR, minutes: 30 },
  { label: "13–13:30", startSec: 13 * HOUR, endSec: 13 * HOUR + 30 * MINUTE, minutes: 30 },
  { label: "13:30–14", startSec: 13 * HOUR + 30 * MINUTE, endSec: 14 * HOUR, minutes: 30 },
  { label: "14–14:30", startSec: 14 * HOUR, endSec: 14 * HOUR + 30 * MINUTE, minutes: 30 },
  { label: "14:30–15", startSec: 14 * HOUR + 30 * MINUTE, endSec: 15 * HOUR, minutes: 30 },
  { label: "15–15:30", startSec: 15 * HOUR, endSec: 15 * HOUR + 30 * MINUTE, minutes: 30 },
  { label: "15:30–16", startSec: 15 * HOUR + 30 * MINUTE, endSec: 16 * HOUR, minutes: 30 },
  { label: "16–16:30", startSec: 16 * HOUR, endSec: 16 * HOUR + 30 * MINUTE, minutes: 30 },
  { label: "16:30–17", startSec: 16 * HOUR + 30 * MINUTE, endSec: 17 * HOUR, minutes: 30 },
  { label: "17–17:05", startSec: 17 * HOUR, endSec: 17 * HOUR + 5 * MINUTE, minutes: 5 },
]

/** Una unidad de trabajo ubicada por su INICIO (fecha + segundos ART del día). */
export type HourlyMemberTask = {
  /** YYYY-MM-DD (día ART de la tarea). */
  date: string
  /** Segundos ART del día del INICIO de la tarea. */
  atSec: number
}

/** Tareas de UN miembro del scope (célula y nombre ya resueltos por el caller). */
export type HourlyMemberInput = {
  memberId: string
  personId?: string | null
  displayName: string
  celula?: string | null
  tasks: ReadonlyArray<HourlyMemberTask>
}

export type InitiativeHourlyCelula = {
  celula: string
  values: number[]
}

export type InitiativeHourlyUser = {
  memberId: string
  personName: string
  celula: string | null
  values: number[]
}

export type InitiativeHourlyTasks = {
  buckets: readonly InitiativeHourlyBucket[]
  /** Promedio por franja sobre TODOS los miembros del scope cargado. */
  iniciativa: number[]
  /** Una serie por célula presente en los datos (las sin célula se omiten). */
  celulas: InitiativeHourlyCelula[]
  /** Una serie por miembro cargado (incluye a los que no tuvieron tareas: 0). */
  usuarios: InitiativeHourlyUser[]
  /** Tope FIJO del eje Y (múltiplo de 5, mínimo 5) sobre todos los scopes. */
  yMax: number
}

/** Índice de franja del inicio; −1 si cae fuera del turno definido. */
export function initiativeHourlyBucketIndex(atSec: number): number {
  for (let i = 0; i < INITIATIVE_HOURLY_BUCKETS.length; i += 1) {
    const bucket = INITIATIVE_HOURLY_BUCKETS[i]
    if (atSec >= bucket.startSec && atSec < bucket.endSec) return i
  }
  return -1
}

/** Conteos por franja de UN miembro y día (length = cantidad de franjas). */
type MemberByDate = Map<string, number[]>

function emptyCounts(): number[] {
  return new Array<number>(INITIATIVE_HOURLY_BUCKETS.length).fill(0)
}

/** Máximo sobre todas las series, redondeado a múltiplo de 5 (mínimo 5). */
function fixedYMax(series: ReadonlyArray<ReadonlyArray<number>>): number {
  let max = 0
  for (const values of series) {
    for (const value of values) {
      if (Number.isFinite(value) && value > max) max = value
    }
  }
  if (!(max > 0)) return 5
  return Math.max(5, Math.ceil(max / 5) * 5)
}

export function buildInitiativeHourlyTasks(
  members: ReadonlyArray<HourlyMemberInput>,
  days: ReadonlyArray<string>,
): InitiativeHourlyTasks {
  const rangeDays = [...new Set(days)].sort()
  const rangeDaySet = new Set(rangeDays)

  // Conteos por miembro: Map<date, number[]> + set de días activos.
  const countsByMember = new Map<string, MemberByDate>()
  const activeDaysByMember = new Map<string, Set<string>>()
  for (const member of members) {
    const byDate: MemberByDate = new Map()
    const activeDays = new Set<string>()
    for (const task of member.tasks) {
      if (!rangeDaySet.has(task.date)) continue
      const index = initiativeHourlyBucketIndex(task.atSec)
      if (index < 0) continue
      let counts = byDate.get(task.date)
      if (!counts) {
        counts = emptyCounts()
        byDate.set(task.date, counts)
      }
      counts[index] += 1
      activeDays.add(task.date)
    }
    countsByMember.set(member.memberId, byDate)
    activeDaysByMember.set(member.memberId, activeDays)
  }

  /** Serie de un subconjunto de miembros: promedio por día con movimiento. */
  const seriesFor = (group: ReadonlyArray<HourlyMemberInput>): number[] => {
    const movementDays = rangeDays.filter((day) =>
      group.some((member) => activeDaysByMember.get(member.memberId)?.has(day) === true),
    )
    const values = emptyCounts()
    if (movementDays.length === 0) return values
    for (const day of movementDays) {
      const activeUsers = group.filter(
        (member) => activeDaysByMember.get(member.memberId)?.has(day) === true,
      ).length
      if (activeUsers === 0) continue
      for (let bucket = 0; bucket < values.length; bucket += 1) {
        let count = 0
        for (const member of group) {
          count += countsByMember.get(member.memberId)?.get(day)?.[bucket] ?? 0
        }
        values[bucket] += count / activeUsers
      }
    }
    return values.map((value) => Math.ceil(value / movementDays.length))
  }

  const iniciativa = seriesFor(members)

  const celulaNames = [...new Set(members.map((member) => member.celula).filter((c): c is string => Boolean(c)))].sort(
    (a, b) => a.localeCompare(b, "es"),
  )
  const celulas: InitiativeHourlyCelula[] = celulaNames.map((celula) => ({
    celula,
    values: seriesFor(members.filter((member) => member.celula === celula)),
  }))

  const usuarios: InitiativeHourlyUser[] = [...members]
    .sort((a, b) => a.displayName.localeCompare(b.displayName, "es"))
    .map((member) => ({
      memberId: member.memberId,
      personName: member.displayName,
      celula: member.celula ?? null,
      values: seriesFor([member]),
    }))

  const yMax = fixedYMax([
    iniciativa,
    ...celulas.map((entry) => entry.values),
    ...usuarios.map((entry) => entry.values),
  ])

  return {
    buckets: INITIATIVE_HOURLY_BUCKETS,
    iniciativa,
    celulas,
    usuarios,
    yMax,
  }
}
