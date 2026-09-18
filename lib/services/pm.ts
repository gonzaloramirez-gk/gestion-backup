/**
 * PM overview use cases — cross-tenant read-only aggregates.
 *
 * Everything here is called with the TARGET supervisor id; the PM only
 * watches. The overview intentionally avoids heavy per-task payloads
 * (no getTaskSheetView): task + goalViews are enough for the comparison.
 */
import { listSupervisorsForPm } from "@/lib/db/repos/users-switch"
import { getAllTasks } from "@/lib/services/tasks"
import { getTaskGoalViews } from "@/lib/services/task-sheets"
export type PmOverviewRow = {
  userId: string
  username: string
  celula: string | null
  memberCount: number
  activeMemberCount: number
  /** Tareas con planilla vinculada (sheet_url). */
  tasksWithSheet: number
  /** Tareas con planilla cuyo último sync falló (last_sync_error). */
  tasksWithError: number
  /** Objetivos de planilla ACTIVOS. */
  goalCount: number
  /** Objetivos activos con al menos un miembro por debajo de la meta (delta < 0). */
  goalsBehind: number
  /**
   * Promedio (redondeado) del progressPct de los miembros asignados en los
   * objetivos activos; null si no hay miembros con progreso que promediar.
   */
  avgProgress: number | null
}

/**
 * Resumen comparativo de todos los supervisores para la vista del PM.
 * Por cada supervisor: estado de sus planillas (tareas, errores de sync) y
 * de sus objetivos activos (cantidad, atrasados, cumplimiento promedio).
 */
export async function getPmOverview(): Promise<PmOverviewRow[]> {
  const supervisors = await listSupervisorsForPm()
  // Tasks are central now: one global fetch, counts per supervisor keyed by
  // created_by (audit) — a task counts for the cell that created it.
  const allTasks = await getAllTasks()

  return Promise.all(
    supervisors.map(async (supervisor) => {
      const tasks = allTasks.filter((task) => task.createdBy === supervisor.id)
      const goalViews = await getTaskGoalViews(supervisor.id)

      const sheetTasks = tasks.filter((task) => task.sheetUrl)
      const activeGoals = goalViews.filter((view) => view.goal.status === "active")

      let goalsBehind = 0
      let progressSum = 0
      let progressCount = 0
      for (const view of activeGoals) {
        if (view.rows.some((row) => row.delta < 0)) goalsBehind += 1
        for (const row of view.rows) {
          progressSum += row.progressPct
          progressCount += 1
        }
      }

      return {
        userId: supervisor.id,
        username: supervisor.username,
        celula: supervisor.celula,
        memberCount: supervisor.memberCount,
        activeMemberCount: supervisor.activeMemberCount,
        tasksWithSheet: sheetTasks.length,
        tasksWithError: sheetTasks.filter((task) => task.lastSyncError).length,
        goalCount: activeGoals.length,
        goalsBehind,
        avgProgress: progressCount > 0 ? Math.round(progressSum / progressCount) : null,
      }
    }),
  )
}
