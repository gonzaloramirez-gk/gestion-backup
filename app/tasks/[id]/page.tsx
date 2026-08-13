import Link from "next/link"
import { redirect } from "next/navigation"

import { PageHeader } from "@/components/layout/page-header"
import { SyncWatcher } from "@/components/feature/sync-watcher"
import { TaskSheetDetail } from "@/components/feature/task-sheet-detail"
import { requireAuth } from "@/lib/auth-guard"
import { getUserById } from "@/lib/db/repos/users"
import { getTask } from "@/lib/services/tasks"
import { getTaskSheetView, getTaskGoals, getTaskGoalView } from "@/lib/services/task-sheets"
import { cn } from "@/lib/utils"

export const metadata = {
  title: "Tarea",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

type Props = {
  params: Promise<{ id: string }>
  searchParams: Promise<{ celula?: string }>
}

/**
 * Task detail: when the task has a linked Google Sheets planilla, this page
 * shows the imported counts (per member, per day, with the result breakdown),
 * gap analysis, per-row detail via accordion, and embedded goal management.
 *
 * `?celula=` recorta los resultados a los usuarios de esa célula (server-
 * side: stats/gaps/windows se construyen solo con esa célula).
 */
export default async function TaskDetailPage({ params, searchParams }: Props) {
  const userId = await requireAuth()
  const user = await getUserById(userId)
  const { id } = await params
  const { celula } = await searchParams

  const task = await getTask(id)
  if (!task) redirect("/tasks")
  if (!task.sheetUrl) redirect("/tasks")

  const viewer = { id: userId, role: user?.role ?? "supervisor" }

  // Vista sin filtro para conocer las células disponibles del roster.
  const [fullView, allGoals] = await Promise.all([
    getTaskSheetView(viewer, id),
    getTaskGoals(userId),
  ])

  // Selector de células: TODAS las del roster de la tarea (sin filtro de
  // rol). Default: la célula del supervisor; la PM ve "Todas".
  const celulas = fullView.celulas
  const defaultCelula = viewer.role === "supervisor" && !celula ? (user?.celula && celulas.includes(user.celula) ? user.celula : celulas[0]) : null
  const activeCelula = celula && celulas.includes(celula) ? celula : defaultCelula

  const view = activeCelula ? await getTaskSheetView(viewer, id, activeCelula) : fullView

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

      {/* Filtro por célula — el supervisor ve su célula por default y puede
          elegir otra; la PM ve todas y puede recortar por célula. */}
      {celulas.length > 1 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-sm font-medium text-muted-foreground">Célula:</span>
          {viewer.role !== "supervisor" ? (
            <Link
              href={`/tasks/${id}`}
              className={cn(
                "rounded-full px-3 py-1.5 text-sm font-medium transition-colors",
                !activeCelula
                  ? "bg-foreground text-background"
                  : "bg-foreground/5 text-muted-foreground hover:bg-foreground/10 hover:text-foreground",
              )}
            >
              Todas
            </Link>
          ) : null}
          {celulas.map((c) => (
            <Link
              key={c}
              href={`/tasks/${id}?celula=${encodeURIComponent(c)}`}
              className={cn(
                "rounded-full px-3 py-1.5 text-sm font-medium transition-colors",
                activeCelula === c
                  ? "bg-foreground text-background"
                  : "bg-foreground/5 text-muted-foreground hover:bg-foreground/10 hover:text-foreground",
              )}
            >
              {c}
            </Link>
          ))}
        </div>
      ) : null}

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
