/** Informational task use cases — global (tasks are NOT tenant-owned). */
import { cache } from "react"

import type { Task } from "@/lib/domain"
import { todayISO } from "@/lib/domain/date"
import { deleteTaskById, getTaskById, insertTask, listTasks, markTaskCompleted, markTaskUncompleted, updateTaskById } from "@/lib/db/repos/tasks"
import { normalizeSheetUrl } from "@/lib/services/task-sheets"

const memoList = cache(() => listTasks())
const memoById = cache((id: string) => getTaskById(id))

export type CreateTaskInput = { title: string; description?: string; sheetUrl?: string | null; gapThresholdSeconds?: number }
export type UpdateTaskInput = { title?: string; description?: string | null; sheetUrl?: string | null; gapThresholdSeconds?: number }

export async function getAllTasks(): Promise<Task[]> { return memoList() }
export async function getTask(id: string): Promise<Task | undefined> { return memoById(id) }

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
  })
}

export async function updateTask(id: string, patch: UpdateTaskInput): Promise<Task> {
  const sheetUrl = patch.sheetUrl === undefined ? undefined : normalizeSheetUrl(patch.sheetUrl)
  if (patch.sheetUrl !== undefined && !sheetUrl) throw new Error("La URL no es una planilla de Google Sheets válida.")
  const updated = await updateTaskById(id, { ...patch, title: patch.title?.trim(), sheetUrl })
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
