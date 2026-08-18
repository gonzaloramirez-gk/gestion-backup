/**
 * Pure domain types — hojas de Google Sheets vinculadas a tareas.
 *
 * Una tarea puede tener una hoja pública: el server baja el CSV
 * periódicamente, traduce los usuarios a miembros (task_sheet_members) y
 * agrega conteos diarios por resultado (task_daily_stats). Los objetivos de
 * hoja miden tareas 'done' por miembro dentro de un período.
 */

import { SHEET_GOAL_TYPES, SHEET_RESULTS, type SheetGoalType, type SheetResult } from "@/lib/db/schema"

export type { SheetGoalType, SheetResult }
export { SHEET_GOAL_TYPES, SHEET_RESULTS }

export const SHEET_RESULT_LABELS: Record<SheetResult, string> = {
  done: "Hechas",
  found: "Found",
  hard_match: "Hard match",
  soft_match: "Soft match",
  not_found: "Not found",
  no_match: "No match",
  other: "Otros",
}

export const SHEET_GOAL_TYPES_LABELS: Record<SheetGoalType, string> = {
  daily: "Diario",
  weekly: "Semanal",
  monthly: "Mensual",
}

/** Vínculo miembro ↔ usuario en la planilla (ej: miembro Eduardo → ext_cardedua). */
export type TaskSheetMember = {
  taskId: string
  memberId: string
  sheetUser: string
}

export type TaskDayStat = {
  taskId: string
  memberId: string
  /** ISO date (YYYY-MM-DD) — la columna FECHA de la planilla. */
  date: string
  result: SheetResult
  count: number
  /** Elapsed-time metrics (seconds). Only present when rows_with_elapsed > 0. */
  avgElapsedSeconds?: number
  minElapsedSeconds?: number
  maxElapsedSeconds?: number
  rowsWithElapsed?: number
  /** Gap (free time) metrics. Only present on result="done" rows with gap_count > 0. */
  totalGapSeconds?: number
  maxGapSeconds?: number
  gapCount?: number
  coverageStart?: string
  coverageEnd?: string
}

/** Un gap individual: ventana de tiempo sin tareas entre dos filas. */
export type TaskGapDetail = {
  /** Fin de la tarea anterior — donde empieza el tiempo libre ("YYYY-MM-DD HH:MM:SS"). */
  from: string
  /** Inicio de la tarea siguiente — donde termina el tiempo libre. */
  to: string
  /** Duración del gap en segundos. */
  seconds: number
}

/** Una ventana de trabajo individual (task block con timestamps). */
export type TaskWindow = {
  /** "YYYY-MM-DD HH:MM:SS" */
  start: string
  /** "YYYY-MM-DD HH:MM:SS" */
  end: string
}

/** Individual CSV row imported from a sheet task — preserves import order. */
export type TaskSheetRow = {
  id: number
  taskId: string
  memberId: string
  date: string
  result: SheetResult
  timestampStart: string | null
  timestampEnd: string | null
  elapsedSeconds: number | null
  sortOrder: number
  /** Decisiones de la planilla 1688: Detail crudo y atributos elegidos. */
  detailJson?: string | null
  offeringAttValorDecision?: string | null
  rivalAttValorDecision?: string | null
}

export type TaskGoal = {
  id: string
  userId: string
  taskId: string
  name: string
  /** Meta diaria/semanal/mensual POR USUARIO. */
  target: number
  type: SheetGoalType
  status: "active" | "archived"
  /** Members this goal applies to. Empty array = all mapped members. */
  memberIds: string[]
  /**
   * Período snapshot (rollover diario): el día archivado conserva su rango
   * fijo; los objetivos creados por rollover nacen con startDate = endDate =
   * hoy. Null en objetivos pre-migración 023 (usan ancla dinámica).
   */
  startDate: string | null
  endDate: string | null
  createdAt: string
}
