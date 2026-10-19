/**
 * Pure domain types — daily attendance.
 *
 * One row per member per day: presence is recorded explicitly (who showed up
 * and is active); absence is the lack of a row.
 */

export type Attendance = {
  id: string
  memberId: string
  /** ISO date (YYYY-MM-DD). */
  date: string
  /** Wall-clock time (HH:MM) when the mark was made; null for pre-migration rows. */
  markedAt: string | null
  /** ISO date (YYYY-MM-DD) when the mark was created. */
  createdAt: string
}

/**
 * Tipo predefinido de una justificación de inasistencia. Reusa los tipos de
 * time-off (una sola lista de motivos para toda la app): vacaciones, licencia,
 * enfermedad, feriado y sanción. El detalle libre va en `motive`.
 */
export const ATTENDANCE_JUSTIFICATION_TYPES = ["vacation", "license", "sickness", "holiday", "sanction"] as const
export type AttendanceJustificationType = (typeof ATTENDANCE_JUSTIFICATION_TYPES)[number]

/** Etiqueta en español de cada tipo de justificación de inasistencia. */
export const ATTENDANCE_JUSTIFICATION_TYPE_LABEL: Record<AttendanceJustificationType, string> = {
  vacation: "Vacaciones",
  license: "Licencia",
  sickness: "Enfermedad",
  holiday: "Feriado",
  sanction: "Sanción",
}

/** True si el valor (input de form/action) es un tipo de justificación válido. */
export function isAttendanceJustificationType(value: unknown): value is AttendanceJustificationType {
  return typeof value === "string" && (ATTENDANCE_JUSTIFICATION_TYPES as readonly string[]).includes(value)
}

/** Justificación de inasistencia de un día (migration 109). */
export type AttendanceJustification = {
  id: string
  memberId: string
  /** ISO date (YYYY-MM-DD) justificada. */
  date: string
  type: AttendanceJustificationType
  /** Detalle en texto libre. */
  motive: string
  /** users.id del autor. */
  authorUserId: string
  /** ISO timestamp de creación. */
  createdAt: string
}
