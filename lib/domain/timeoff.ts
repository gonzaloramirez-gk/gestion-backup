/**
 * Pure domain types — time-off calendar entries.
 */

export const TIME_OFF_TYPES = ["vacation", "license", "sickness", "holiday", "sanction"] as const

export type TimeOffType = (typeof TIME_OFF_TYPES)[number]

export const TIME_OFF_STATUSES = ["pending", "approved", "rejected"] as const

export type TimeOffStatus = (typeof TIME_OFF_STATUSES)[number]

/**
 * Etiqueta en español de cada tipo/estado de ausencia. Fuente única para las
 * vistas de solo lectura (ficha de matcheador) que antes imprimían la clave
 * cruda ("vacation", "approved") al usuario.
 */
export const TIME_OFF_TYPE_LABEL: Record<TimeOffType, string> = {
  vacation: "Vacaciones",
  license: "Licencia",
  sickness: "Enfermedad",
  holiday: "Feriado",
  sanction: "Sanción",
}

export const TIME_OFF_STATUS_LABEL: Record<TimeOffStatus, string> = {
  pending: "Pendiente",
  approved: "Aprobada",
  rejected: "Rechazada",
}

export type TimeOffEntry = {
  id: string
  memberId: string
  /** ISO date (YYYY-MM-DD), inclusive. */
  startDate: string
  /** ISO date (YYYY-MM-DD), inclusive. */
  endDate: string
  type: TimeOffType
  status: TimeOffStatus
  note?: string
  /** ISO date (YYYY-MM-DD) when the entry was created. */
  createdAt: string
  /**
   * Origin of the entry (design D7). `peopleforce` rows are a read-only
   * mirror of PeopleForce (never editable/deletable, id `pf-<id>`); manual
   * rows and existing callers are untouched when omitted.
   */
  source?: "manual" | "peopleforce"
  /**
   * Detalle del evento PeopleForce (migration 059). Solo en entries con
   * source 'peopleforce'; opcional para no romper los consumers existentes.
   * Las barras PF con pfDetail se vuelven clickeables (modal PfLeaveDialog).
   */
  pfDetail?: PfLeaveDetail | null
  /**
   * Licencia PF con la validación desactivada manualmente (migration 107):
   * se muestra marcada como desactivada y NO bloquea tareas/badges.
   */
  deactivated?: boolean
}

/** Aprobación interna de una licencia PF (el filtrado de Pamela 331174 se hace al mostrar, no al guardar). */
export type PfLeaveApproval = {
  id: number
  name: string
  state: string
}

/** Adjunto de una licencia PF (las urls de PeopleForce expiran: se muestran tal cual). */
export type PfLeaveAttachment = {
  filename: string
  url: string
}

/** Detalle completo de una licencia PF para el modal (columnas de la migration 059). */
export type PfLeaveDetail = {
  employeeName: string
  comment: string
  approvals: PfLeaveApproval[]
  attachments: PfLeaveAttachment[]
}

/** Alias — consumers use `TimeOff` in most places. */
export type TimeOff = TimeOffEntry

/**
 * Tipos de ausencia corta de PeopleForce que NO cuentan como licencia para
 * daily-tasks (fix 2026-09-16): "Turno médico o trámite rápido" es una
 * ausencia breve — la persona trabaja ese día — y no debe bloquear
 * asignaciones ni aparecer como licencia en daily-tasks (picker, resumen y
 * guard de assignTasks la ignoran). La fila sigue oficial=1 en el espejo:
 * vacaciones, calendario y timeline no cambian.
 *
 * Comparación normalizada (minúsculas, sin tildes, espacios colapsados) para
 * no depender de la capitalización exacta que devuelva la API.
 */
const SHORT_LEAVE_TYPES: ReadonlySet<string> = new Set(["turno medico o tramite rapido"])

function normalizeLeaveType(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ")
}

/** True si el leave_type de PF es una ausencia corta (no licencia para daily-tasks). */
export function isShortLeaveType(leaveType: string): boolean {
  return SHORT_LEAVE_TYPES.has(normalizeLeaveType(leaveType))
}

/**
 * True si una licencia PF se puede desactivar desde /calendar (supervisor/PM):
 * todas menos las vacaciones. Comparación normalizada (minúsculas, sin
 * tildes) como isShortLeaveType.
 */
export function isDeactivatablePfLeaveType(leaveType: string): boolean {
  return normalizeLeaveType(leaveType) !== "vacaciones"
}

/**
 * Suma N meses calendario a una fecha ISO (YYYY-MM-DD) en UTC, con clamp de
 * fin de mes: el día se conserva cuando el mes destino lo tiene, o se recorta
 * al último día del mes (31/01 + 1 → 28/02 en año no bisiesto, 29/02 en
 * bisiesto). Soporta N negativo. Formato de salida siempre YYYY-MM-DD.
 */
export function addMonthsISO(iso: string, n: number): string {
  const [year, month, day] = iso.split("-").map(Number)
  const months = Math.trunc(n)
  const targetMonthIndex = month - 1 + months
  const targetYear = year + Math.floor(targetMonthIndex / 12)
  const targetMonth = ((targetMonthIndex % 12) + 12) % 12
  const daysInTargetMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate()
  const clampedDay = Math.min(day, daysInTargetMonth)
  const pad = (value: number): string => String(value).padStart(2, "0")
  return `${targetYear}-${pad(targetMonth + 1)}-${pad(clampedDay)}`
}
