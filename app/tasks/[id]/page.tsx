import { redirect } from "next/navigation"
import { ArchiveIcon } from "lucide-react"

import { PageHeader } from "@/components/layout/page-header"
import { SyncWatcher } from "@/components/feature/sync-watcher"
import { TaskSheetDetail } from "@/components/feature/task-sheet-detail"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { requireAuth } from "@/lib/auth-guard"
import { getUserById } from "@/lib/db/repos/users-switch"
import { getTask } from "@/lib/services/tasks"
import { getTaskSheetView, getTaskGoals, getTaskGoalView } from "@/lib/services/task-sheets"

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
 * El filtro por célula es 100% CLIENT-SIDE: el server trae los datos de
 * TODA la tarea (unscoped) y `TaskSheetDetail` filtra al instante — sin
 * round-trip, sin skeleton. `?celula=` solo define el default inicial.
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

  // Todos los datos de la tarea (todas las células) de una sola llamada —
  // el cambio de célula filtra en el cliente, sin re-consulta.
  const [fullView, allGoals] = await Promise.all([
    getTaskSheetView(viewer, id, null, { unscoped: true }),
    getTaskGoals(userId),
  ])

  // Célula por default: la del supervisor (si está en el roster); la PM ve
  // todas. `?celula=` inicial del deep-link manda.
  const celulas = fullView.celulas
  const defaultCelula =
    celula && celulas.includes(celula)
      ? celula
      : user?.role !== "pm" && user?.celula && celulas.includes(user.celula)
        ? user.celula
        : null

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
      <SyncWatcher initialLastSyncedAt={fullView.task.lastSyncedAt} />
      <PageHeader
        eyebrow="Tarea"
        title="Conteos de la planilla"
        description={`Importados automáticamente desde la hoja vinculada a "${fullView.task.title}".`}
      />

      {fullView.task.archivedAt ? (
        <Alert>
          <ArchiveIcon className="size-4" aria-hidden />
          <AlertTitle>Iniciativa archivada</AlertTitle>
          <AlertDescription>
            No se sincroniza. El historial se conserva.
          </AlertDescription>
        </Alert>
      ) : null}

      <TaskSheetDetail
        task={fullView.task}
        members={fullView.members}
        stats={fullView.stats}
        elapsed={fullView.elapsed}
        gaps={fullView.gaps}
        gapDetails={fullView.gapDetails}
        intensity={fullView.intensity}
        defaultCelula={defaultCelula}
        showCelulaFilter
        goalViews={activeGoalViews}
        archivedGoalViews={archivedGoalViews}
        readOnly={viewer.role === "pm"}
        viewerCelula={user?.celula ?? null}
      />
    </div>
  )
}
