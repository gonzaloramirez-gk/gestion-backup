/** Informational task use cases — global (tasks are NOT tenant-owned). */
import { cache } from "react"

import type { Task } from "@/lib/domain"
import { todayISO } from "@/lib/domain/date"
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
} from "@/lib/db/repos/tasks"
import { getUserById } from "@/lib/db/repos/users"
import { normalizeSheetUrl, type SheetColumnMap } from "@/lib/services/task-sheets"

const memoList = cache(() => listTasks())
const memoById = cache((id: string) => getTaskById(id))
const memoArchivedList = cache(() => listArchivedTasksWithSheetUrl())

export type CreateTaskInput = { title: string; description?: string; sheetUrl?: string | null; gapThresholdSeconds?: number; sheetColumnMap?: SheetColumnMap | null }
export type UpdateTaskInput = { title?: string; description?: string | null; sheetUrl?: string | null; gapThresholdSeconds?: number; sheetColumnMap?: SheetColumnMap | null }

export async function getAllTasks(): Promise<Task[]> { return memoList() }
export async function getTask(id: string): Promise<Task | undefined> { return memoById(id) }
/** Iniciativas archivadas con hoja (sección "Archivadas" de Tareas). */
export async function getArchivedTasks(): Promise<Task[]> { return memoArchivedList() }

/**
 * Normaliza + valida el mapa de columnas del form → JSON crudo para
 * tasks.sheet_column_map. `null`/`undefined` limpian (legacy). Roles
 * requeridos: usuario, fecha y al menos un resultado; el resto son
 * opcionales (string | null). `combineResults` es opcional (boolean,
 * default false): define el modo COMBINAR del sync.
 */
export function sheetColumnMapToJson(map: SheetColumnMap | null | undefined): string | null {
  if (map === null || map === undefined) return null
  const user = map.user?.trim() || null
  const date = map.date?.trim() || null
  const results = [...new Set((map.results ?? []).map((r) => r.trim()).filter(Boolean))]
  if (!user || !date) throw new Error("El mapa de columnas necesita usuario y fecha.")
  if (results.length === 0) throw new Error("El mapa de columnas necesita al menos un resultado.")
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
  const sheetUrl = normalizeSheetUrl(input.sheetUrl)
  if (input.sheetUrl && !sheetUrl) throw new Error("La URL no es una planilla de Google Sheets válida.")
  return insertTask(createdBy, {
    title: input.title.trim(),
    description: input.description?.trim() || undefined,
    sheetUrl,
    gapThresholdSeconds: input.gapThresholdSeconds,
    sheetColumnMap: sheetColumnMapToJson(input.sheetColumnMap),
  })
}

export async function updateTask(id: string, patch: UpdateTaskInput): Promise<Task> {
  const sheetUrl = patch.sheetUrl === undefined ? undefined : normalizeSheetUrl(patch.sheetUrl)
  if (patch.sheetUrl !== undefined && !sheetUrl) throw new Error("La URL no es una planilla de Google Sheets válida.")
  // sheetColumnMap se normaliza aparte (objeto → JSON crudo); el resto pasa tal cual.
  const { sheetColumnMap, ...rest } = patch
  const updated = await updateTaskById(id, {
    ...rest,
    title: patch.title?.trim(),
    sheetUrl,
    ...(sheetColumnMap !== undefined ? { sheetColumnMap: sheetColumnMapToJson(sheetColumnMap) } : {}),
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