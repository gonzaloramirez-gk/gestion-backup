import { redirect, notFound } from "next/navigation"

import { PageHeader } from "@/components/layout/page-header"
import { SyncWatcher } from "@/components/feature/sync-watcher"
import { TaskSheetDetail } from "@/components/feature/task-sheet-detail"
import { requirePm } from "@/lib/auth-guard"
import { getUserById } from "@/lib/db/repos/users"
import { getTask } from "@/lib/services/tasks"
import { getTaskSheetView, getTaskGoals, getTaskGoalView } from "@/lib/services/task-sheets"

export const metadata = {
  title: "Tarea",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

type Props = {
  params: Promise<{ userId: string; taskId: string }>
}

/**
 * PM read-only view of a supervisor's task detail: the same rich planilla
 * dashboard supervisors see (counts, gaps, timeline, goals) without any
 * mutation — no sync button, no goal creation/editing. Cross-tenant: all
 * services run with the supervisor's id.
 */
export default async function PmTaskDetailPage({ params }: Props) {
  const { userId, taskId } = await params
  const pmId = await requirePm()
  const supervisor = await getUserById(userId)
  if (!supervisor || supervisor.role !== "supervisor") notFound()

  const task = await getTask(taskId)
  if (!task) redirect("/pm")
  if (!task.sheetUrl) redirect("/pm")

  const viewer = { id: pmId, role: "pm" as const }

  const [view, allGoals] = await Promise.all([
    getTaskSheetView(viewer, taskId),
    getTaskGoals(userId),
  ])

  const taskGoals = allGoals.filter((g) => g.taskId === taskId)
  const taskGoalViews = await Promise.all(
    taskGoals.map((g) => getTaskGoalView(g)),
  )

  // Activos para la lista; archivados CON período fijo para el historial.
  const activeGoalViews = taskGoalViews.filter((v) => v.goal.status === "active")
  const archivedGoalViews = taskGoalViews
    .filter((v) => v.goal.status === "archived" && v.goal.endDate)
    .sort((a, b) => (b.goal.endDate ?? "").localeCompare(a.goal.endDate ?? ""))

  return (
    <div className="space-y-6">
      <SyncWatcher intervalMs={15_000} initialLastSyncedAt={view.task.lastSyncedAt} />
      <PageHeader
        eyebrow={`Célula · ${supervisor.username}`}
        title="Conteos de la planilla"
        description={`Vista de solo lectura de "${view.task.title}" — el supervisor opera, la PM observa.`}
      />
      <TaskSheetDetail
        task={view.task}
        members={view.members}
        stats={view.stats}
        elapsed={view.elapsed}
        gaps={view.gaps}
        gapDetails={view.gapDetails}
        taskWindows={view.taskWindows}
        goalViews={activeGoalViews}
        archivedGoalViews={archivedGoalViews}
        readOnly
      />
    </div>
  )
}
