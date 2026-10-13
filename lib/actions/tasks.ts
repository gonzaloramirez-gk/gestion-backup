"use server"

import { revalidatePath } from "next/cache"

import {
  archiveTask,
  assertMaxGapToleranceSeconds,
  createTask,
  deleteTask,
  getTask,
  toggleTaskDone,
  unarchiveTask,
  updateTask,
  type CreateTaskInput,
  type UpdateTaskInput,
} from "@/lib/services/tasks"
import {
  analyzeTaskSheet,
  archiveTaskGoal,
  assertTaskSheetInput,
  createTaskGoal,
  deleteTaskGoal,
  getTaskSheetMembers,
  isSheetPullDisabled,
  parseSheetUrl,
  suggestColumnMap,
  syncTaskSheet,
  updateTaskGoal,
  type CreateTaskGoalInput,
  type SheetColumnMapSuggestion,
  type TaskSyncSummary,
  type UpdateTaskGoalInput,
} from "@/lib/services/task-sheets"
import { replaceTaskSheetMembers } from "@/lib/db/repos/task-sheets-switch"
import { setTaskSyncError } from "@/lib/db/repos/tasks-switch"
import { getTaskWindowsForDates, getTaskMemberPauseNetForDates } from "@/lib/services/task-sheets"
import { runActionResult, type ActionResult } from "@/lib/actions/result"
import { getCurrentUserId } from "@/lib/auth"
import type { Task, TaskGapDetail, TaskGoal, TaskSheetMember, TaskWindow } from "@/lib/domain"
import type { SheetPauseTotals } from "@/lib/domain/baches"

function revalidate(taskId?: string): void {
  revalidatePath("/tasks")
  // /seguimiento combina arriba las tareas con planilla (misma fuente que
  // /tasks) — revalidarla acá mantiene vivas las actions en ambas rutas.
  revalidatePath("/seguimiento")
  revalidatePath("/goals")
  revalidatePath("/")
  if (taskId) revalidatePath(`/tasks/${taskId}`)
}

export type CreateTaskActionResult = { task: Task; sync: TaskSyncSummary | null }

/**
 * Estado de sync del alta/edición de una tarea. Tres casos:
 * - SIN `sheetUrl`: no hay pull que correr. Un `last_sync_error` viejo (de una
 *   URL que se quitó, o de un pull fallido de una hoja inaccesible) ya no
 *   aplica → se limpia. Es el camino limpio para una planilla **push-only**
 *   (los datos entran por el push de Apps Script; el reporte se arma con
 *   `task_sheet_rows`, no necesita URL).
 * - Con URL y pull deshabilitado (`SHEET_PULL_DISABLED_*`): no intenta bajar la
 *   hoja (puede ser privada) y limpia un error viejo.
 * - Con URL normal: sync tolerante — un fallo del fetch no bloquea el guardado
 *   (vuelve como warning; el error queda en `last_sync_error`).
 */
async function syncTaskSheetForSave(
  task: Task,
  members: TaskSheetMembersInput,
): Promise<TaskSyncSummary | null> {
  // El mapeo miembro↔usuario es de la TAREA, no de la hoja: se persiste SIEMPRE
  // (también en push-only sin URL, donde la hoja no se puede leer). Antes, sin
  // URL no se guardaba y el mapeo se "perdía" al editar.
  await replaceTaskSheetMembers(task.id, members)
  if (!task.sheetUrl) {
    // Sin planilla no hay pull: limpiar un error de sync viejo (de una URL que
    // se quitó, o de un pull fallido de una hoja inaccesible).
    await setTaskSyncError(task.id, null).catch(() => {})
    return null
  }
  if (isSheetPullDisabled(task)) {
    await setTaskSyncError(task.id, null).catch(() => {})
    return null
  }
  return syncTaskSheet(task.id, { tolerateError: true })
}

/** Sheet member mapping submitted with the task form. */
export type TaskSheetMembersInput = Array<{ memberId: string; sheetUser: string }>

export async function createTaskAction(
  input: CreateTaskInput & { sheetMembers?: TaskSheetMembersInput },
): Promise<ActionResult<CreateTaskActionResult>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(async () => {
    // O1: el máximo tolerable es OBLIGATORIO en el alta — se valida acá (input
    // del usuario) además del servicio, sin default silencioso.
    assertMaxGapToleranceSeconds(input.maxGapToleranceSeconds)
    assertTaskSheetInput({ sheetUrl: input.sheetUrl, sheetMembers: input.sheetMembers ?? [] })
    const task = await createTask(userId, input)
    const sync = await syncTaskSheetForSave(task, input.sheetMembers ?? [])
    return { task, sync }
  })
  if (result.ok) revalidate(result.data.task.id)
  return result
}

export async function updateTaskAction(
  id: string,
  patch: UpdateTaskInput & { sheetMembers?: TaskSheetMembersInput },
): Promise<ActionResult<CreateTaskActionResult>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(async () => {
    // La edición exige la tolerancia cuando viaja en el patch (el form la
    // manda siempre); ausente = se conserva la de la tarea.
    if (patch.maxGapToleranceSeconds !== undefined) assertMaxGapToleranceSeconds(patch.maxGapToleranceSeconds)
    const sheetUrl = patch.sheetUrl === undefined ? undefined : patch.sheetUrl || null
    assertTaskSheetInput({ sheetUrl: sheetUrl ?? undefined, sheetMembers: patch.sheetMembers ?? [] })
    const task = await updateTask(id, { ...patch, sheetUrl })
    const sync = await syncTaskSheetForSave(task, patch.sheetMembers ?? [])
    return { task, sync }
  })
  if (result.ok) revalidate(id)
  return result
}

export async function deleteTaskAction(id: string): Promise<ActionResult<null>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(async () => { await deleteTask(id); return null })
  if (result.ok) revalidate()
  return result
}

export async function toggleTaskDoneAction(id: string): Promise<ActionResult<Task>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(() => toggleTaskDone(id))
  if (result.ok) revalidate()
  return result
}

/** Resincronización manual de la planilla de una tarea; devuelve el resumen para la UI. */
export async function syncTaskSheetAction(taskId: string): Promise<ActionResult<TaskSyncSummary>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(async () => {
    const task = await getTask(taskId)
    if (!task) throw new Error("Tarea no encontrada.")
    if (!task.sheetUrl) throw new Error("La tarea no tiene una hoja vinculada.")
    if (task.archivedAt) throw new Error("Iniciativa archivada — desarchivala para sincronizar.")
    return syncTaskSheet(taskId)
  })
  if (result.ok) revalidate(taskId)
  return result
}

/**
 * Ventanas de trabajo de UN miembro en fechas concretas (timeline del
 * detalle expandido, bajo demanda). El payload principal de la vista ya no
 * embarca las ventanas de todo el histórico — este fetch chico corre solo
 * cuando el supervisor expande un miembro.
 */
export async function getTaskWindowsAction(
  taskId: string,
  memberId: string,
  dates: string[],
): Promise<ActionResult<Array<{ date: string; windows: TaskWindow[] }>>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  return runActionResult(async () => {
    const byDate = await getTaskWindowsForDates(taskId, memberId, dates)
    return [...byDate.entries()].map(([date, windows]) => ({ date, windows }))
  })
}

/**
 * Neto de pausas + exceso justificado de UN (task, member) en fechas
 * concretas (cierre del residual de `/tasks/[id]` 2026-09-25): lo consume el
 * header del día expandido cuando la vista NO trae `pauseTotals` (rama
 * unscoped de `/tasks/[id]`). UNA llamada por miembro expandido, acotada a
 * sus días con cobertura — nunca N por gap/día. Mismo gate que
 * `getTaskWindowsAction` (sesión válida; display de datos que el viewer ya ve
 * en el diálogo).
 */
export async function getTaskMemberPauseNetAction(
  taskId: string,
  memberId: string,
  dates: string[],
): Promise<
  ActionResult<{
    pauseTotals: Array<{ date: string; totals: SheetPauseTotals }>
    justifiedExcess: Array<{ date: string; seconds: number }>
    /**
     * Ventanas intra de bache del (miembro, día) — el header las necesita para
     * descontar la justificación de un intra (auditoría 2026-09-30): su `seconds`
     * es el remanente `net − M` y su `from/to` el span de la fila.
     */
    intraBacheWindows: Array<{ date: string; windows: TaskGapDetail[] }>
  }>
> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  return runActionResult(async () => {
    const net = await getTaskMemberPauseNetForDates(taskId, memberId, dates)
    return {
      pauseTotals: [...net.pauseTotals.entries()].map(([date, totals]) => ({ date, totals })),
      justifiedExcess: [...net.justifiedExcess.entries()].map(([date, seconds]) => ({ date, seconds })),
      intraBacheWindows: [...(net.intraBacheWindows.get(memberId) ?? new Map()).entries()].map(
        ([date, windows]) => ({ date, windows: [...windows] }),
      ),
    }
  })
}

/** Análisis de la hoja (botón "Analizar" del form): headers + sugerencia de mapa. NO persiste nada. */
export async function analyzeTaskSheetAction(
  sheetUrl: string,
): Promise<ActionResult<{ headers: string[]; suggestion: SheetColumnMapSuggestion }>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  return runActionResult(async () => {
    if (!parseSheetUrl(sheetUrl)) throw new Error("La URL no es una planilla de Google Sheets válida.")
    const { headers } = await analyzeTaskSheet(sheetUrl)
    return { headers, suggestion: suggestColumnMap(headers) }
  })
}

/** Archiva una iniciativa (solo supervisores): deja de sincronizarse, conserva el historial. */
export async function archiveTaskAction(taskId: string): Promise<ActionResult<Task>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(() => archiveTask(userId, taskId))
  if (result.ok) revalidate(taskId)
  return result
}

/** Desarchiva una iniciativa (solo supervisores): vuelve al sync normal. */
export async function unarchiveTaskAction(taskId: string): Promise<ActionResult<Task>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(() => unarchiveTask(userId, taskId))
  if (result.ok) revalidate(taskId)
  return result
}

// ---------------------------------------------------------------------------
// Objetivos de hoja (por usuario, sobre tareas con hoja vinculada)
// ---------------------------------------------------------------------------

export async function createTaskGoalAction(input: CreateTaskGoalInput): Promise<ActionResult<TaskGoal>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(() => createTaskGoal(userId, input))
  if (result.ok) revalidate()
  return result
}

/** Miembros mapeados a la planilla de una tarea, para los checkboxes del form de objetivos. */
export async function getTaskSheetMembersAction(
  taskId: string,
): Promise<ActionResult<Array<TaskSheetMember & { memberName: string }>>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  return runActionResult(() => getTaskSheetMembers(taskId))
}

export async function archiveTaskGoalAction(id: string): Promise<ActionResult<TaskGoal>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(() => archiveTaskGoal(userId, id))
  if (result.ok) revalidate()
  return result
}

/** Edición del supervisor sobre un objetivo (nombre, meta y/o miembros). */
export async function updateTaskGoalAction(
  id: string,
  patch: UpdateTaskGoalInput,
): Promise<ActionResult<TaskGoal>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(() => updateTaskGoal(userId, id, patch))
  if (result.ok) revalidate()
  return result
}

export async function deleteTaskGoalAction(id: string): Promise<ActionResult<null>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(async () => {
    await deleteTaskGoal(userId, id)
    return null
  })
  if (result.ok) revalidate()
  return result
}
