/** Informational task use cases — global (tasks are NOT tenant-owned). */
import { cache } from "react"

import type { Task } from "@/lib/domain"
import { todayISO } from "@/lib/domain/date"
import { isValidMaxGapToleranceSeconds, MAX_GAP_TOLERANCE_MIN_SECONDS } from "@/lib/domain/task"
import {
  deleteTaskById,
  getTaskById,
  insertTask,
  listArchivedTasksWithSheetUrl,
  listTasks,
  markTaskCompleted,
  markTaskUncompleted,
  setTaskArchived,
  updateTaskById,
} from "@/lib/db/repos/tasks-switch"
import { getUserById } from "@/lib/db/repos/users-switch"
import { isShippingTask, normalizeSheetUrl, type SheetColumnMap } from "@/lib/services/task-sheets"

const memoList = cache(() => listTasks())
const memoById = cache((id: string) => getTaskById(id))
const memoArchivedList = cache(() => listArchivedTasksWithSheetUrl())

export type CreateTaskInput = { title: string; description?: string; sheetUrl?: string | null; gapThresholdSeconds?: number; maxGapToleranceSeconds: number; sheetColumnMap?: SheetColumnMap | null }
export type UpdateTaskInput = { title?: string; description?: string | null; sheetUrl?: string | null; gapThresholdSeconds?: number; maxGapToleranceSeconds?: number; sheetColumnMap?: SheetColumnMap | null }

/**
 * Exige un máximo tolerable válido (O1: es OBLIGATORIO al definir/editar la
 * tarea, sin default silencioso — R1.1). Entrada inválida → error de dominio
 * que la action propaga como `{ ok: false, error }`.
 */
export function assertMaxGapToleranceSeconds(value: unknown): asserts value is number {
  if (!isValidMaxGapToleranceSeconds(value)) {
    throw new Error(
      `El máximo tolerable es obligatorio y debe ser un entero positivo en segundos (mínimo ${MAX_GAP_TOLERANCE_MIN_SECONDS}).`,
    )
  }
}

export async function getAllTasks(): Promise<Task[]> { return memoList() }
export async function getTask(id: string): Promise<Task | undefined> { return memoById(id) }
/** Iniciativas archivadas con hoja (sección "Archivadas" de Tareas). */
export async function getArchivedTasks(): Promise<Task[]> { return memoArchivedList() }

/**
 * Normaliza + valida el mapa de columnas del form → JSON crudo para
 * tasks.sheet_column_map. `null`/`undefined` limpian (legacy). Roles
 * requeridos: usuario, fecha y al menos un resultado — SALVO Shipping
 * (`taskTitle` "Shipping", case-insensitive): sin columna de resultados, cada
 * fila trabajada cuenta como `done`, así que `results: []` vale. Para el
 * resto, el throw por resultados vacíos queda intacto. El resto son
 * opcionales (string | null). `combineResults` es opcional (boolean,
 * default false): define el modo COMBINAR del sync.
 */
export function sheetColumnMapToJson(map: SheetColumnMap | null | undefined, taskTitle?: string): string | null {
  if (map === null || map === undefined) return null
  const user = map.user?.trim() || null
  const date = map.date?.trim() || null
  const results = [...new Set((map.results ?? []).map((r) => r.trim()).filter(Boolean))]
  if (!user || !date) throw new Error("El mapa de columnas necesita usuario y fecha.")
  const shipping = taskTitle !== undefined && isShippingTask({ title: taskTitle })
  if (results.length === 0 && !shipping) throw new Error("El mapa de columnas necesita al menos un resultado.")
  if (shipping) {
    if (results.length > 0)
      throw new Error(
        "Para Shipping, IS_COMPLETED va en Estado, no en Resultado: desmapeá la columna de resultado.",
      )
    if (!map.status?.trim()) throw new Error("Para Shipping mapeá Estado → IS_COMPLETED.")
    if (!map.timestampStart?.trim() || !map.timestampEnd?.trim())
      throw new Error("Para Shipping mapeá inicio/fin → START_TIME / FINISH_TIME.")
  }
  const optional = (value: string | null | undefined): string | null => (value?.trim() ? value.trim() : null)
  return JSON.stringify({
    user,
    date,
    status: optional(map.status),
    results,
    timestampStart: optional(map.timestampStart),
    timestampEnd: optional(map.timestampEnd),
    detail: optional(map.detail),
    offeringAtt: optional(map.offeringAtt),
    rivalAtt: optional(map.rivalAtt),
    combineResults: map.combineResults === true,
  })
}

/** Creates a task; `createdBy` is the current user (audit, not ownership). */
export async function createTask(createdBy: string, input: CreateTaskInput): Promise<Task> {
  if (!input.title.trim()) throw new Error("El título de la tarea es obligatorio.")
  assertMaxGapToleranceSeconds(input.maxGapToleranceSeconds)
  const sheetUrl = normalizeSheetUrl(input.sheetUrl)
  if (input.sheetUrl && !sheetUrl) throw new Error("La URL no es una planilla de Google Sheets válida.")
  return insertTask(createdBy, {
    title: input.title.trim(),
    description: input.description?.trim() || undefined,
    sheetUrl,
    gapThresholdSeconds: input.gapThresholdSeconds,
    maxGapToleranceSeconds: input.maxGapToleranceSeconds,
    sheetColumnMap: sheetColumnMapToJson(input.sheetColumnMap, input.title),
  })
}

export async function updateTask(id: string, patch: UpdateTaskInput): Promise<Task> {
  if (patch.maxGapToleranceSeconds !== undefined) assertMaxGapToleranceSeconds(patch.maxGapToleranceSeconds)
  const sheetUrl = patch.sheetUrl === undefined ? undefined : normalizeSheetUrl(patch.sheetUrl)
  // `null`/"" = LIMPIAR la planilla (válido): sólo un string NO vacío que no
  // parsea es un error. Antes `!== undefined` trataba el `null` como inválido y
  // hacía IMPOSIBLE quitar la URL de una tarea.
  if (typeof patch.sheetUrl === "string" && patch.sheetUrl.trim() !== "" && !sheetUrl) {
    throw new Error("La URL no es una planilla de Google Sheets válida.")
  }
  // sheetColumnMap se normaliza aparte (objeto → JSON crudo); el resto pasa tal cual.
  // Sin título en el patch, el guard de Shipping (results: []) usa el título
  // actual de la tarea.
  const { sheetColumnMap, ...rest } = patch
  const mapTitle = patch.title ?? (await getTaskById(id))?.title
  const updated = await updateTaskById(id, {
    ...rest,
    title: patch.title?.trim(),
    sheetUrl,
    ...(sheetColumnMap !== undefined ? { sheetColumnMap: sheetColumnMapToJson(sheetColumnMap, mapTitle) } : {}),
  })
  if (!updated) throw new Error(`Tarea ${id} no encontrada.`)
  return updated
}

export async function deleteTask(id: string): Promise<void> {
  if (!(await deleteTaskById(id))) throw new Error(`Tarea ${id} no encontrada.`)
}

/** Mark a task as done, stamping today (Argentina) as the completion date. */
export async function completeTask(id: string): Promise<Task> {
  const updated = await markTaskCompleted(id, todayISO())
  if (!updated) throw new Error(`Tarea ${id} no encontrada.`)
  return updated
}

/** Reopen a completed task. */
export async function reopenTask(id: string): Promise<Task> {
  const updated = await markTaskUncompleted(id)
  if (!updated) throw new Error(`Tarea ${id} no encontrada.`)
  return updated
}

/** Complete if pending, reopen if already done. */
export async function toggleTaskDone(id: string): Promise<Task> {
  const task = await getTask(id)
  if (!task) throw new Error(`Tarea ${id} no encontrada.`)
  return task.completedAt ? reopenTask(id) : completeTask(id)
}

/**
 * Archiva una iniciativa (solo supervisores — mismo patrón de autorización
 * que las operaciones de vacaciones): deja de sincronizarse cada 5 minutos
 * pero conserva todo el historial. `archived_at` se sella con el ISO actual.
 */
export async function archiveTask(actorId: string, id: string): Promise<Task> {
  const actor = await getUserById(actorId)
  if (!actor || actor.role !== "supervisor") throw new Error("No autorizado.")
  const updated = await setTaskArchived(id, new Date().toISOString())
  if (!updated) throw new Error(`Tarea ${id} no encontrada.`)
  return updated
}

/** Desarchiva una iniciativa (solo supervisores): vuelve al sync normal. */
export async function unarchiveTask(actorId: string, id: string): Promise<Task> {
  const actor = await getUserById(actorId)
  if (!actor || actor.role !== "supervisor") throw new Error("No autorizado.")
  const updated = await setTaskArchived(id, null)
  if (!updated) throw new Error(`Tarea ${id} no encontrada.`)
  return updated
}