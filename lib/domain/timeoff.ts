/**
 * Pure domain types — time-off calendar entries.
 */

export const TIME_OFF_TYPES = ["vacation", "license", "sickness", "holiday"] as const

export type TimeOffType = (typeof TIME_OFF_TYPES)[number]

export const TIME_OFF_STATUSES = ["pending", "approved", "rejected"] as const

export type TimeOffStatus = (typeof TIME_OFF_STATUSES)[number]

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
