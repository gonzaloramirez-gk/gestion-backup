import { redirect } from "next/navigation"

import { PageHeader } from "@/components/layout/page-header"
import { SyncWatcher } from "@/components/feature/sync-watcher"
import { TaskSheetDetail } from "@/components/feature/task-sheet-detail"
import { requireAuth } from "@/lib/auth-guard"
import { getUserById } from "@/lib/db/repos/users"
import { getTask } from "@/lib/services/tasks"
import { getTaskSheetView, getTaskGoals, getTaskGoalView } from "@/lib/services/task-sheets"

export const metadata = {
  title: "Tarea",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

type Props = {
  params: Promise<{ id: string }>
}

/**
 * Task detail: when the task has a linked Google Sheets planilla, this page
 * shows the imported counts (per member, per day, with the result breakdown),
 * gap analysis, per-row detail via accordion, and embedded goal management.
 */
export default async function TaskDetailPage({ params }: Props) {
  const userId = await requireAuth()
  const user = await getUserById(userId)
  const { id } = await params

  const task = await getTask(id)
  if (!task) redirect("/tasks")
  if (!task.sheetUrl) redirect("/tasks")

  const viewer = { id: userId, role: user?.role ?? "supervisor" }

  const [view, allGoals] = await Promise.all([
    getTaskSheetView(viewer, id),
    getTaskGoals(userId),
  ])

  const taskGoals = allGoals.filter((g) => g.taskId === id)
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
        eyebrow="Tarea"
        title="Conteos de la planilla"
        description={`Importados automáticamente desde la hoja vinculada a "${view.task.title}".`}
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
        readOnly={viewer.role === "pm"}
      />
    </div>
  )
}
