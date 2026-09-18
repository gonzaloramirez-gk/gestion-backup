import { CheckSquareIcon, ChevronDownIcon } from "lucide-react"

import { PageHeader } from "@/components/layout/page-header"
import { TaskForm } from "@/components/feature/task-form"
import { TaskItem } from "@/components/feature/task-item"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { AppleCard, AppleCardTitle } from "@/components/feature/card"
import { requireAuth } from "@/lib/auth-guard"
import { getUserById } from "@/lib/db/repos/users-switch"
import { listUsersByRole } from "@/lib/db/repos/users-switch"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch"
import { getArchivedTasks, getAllTasks } from "@/lib/services/tasks"
import { getTaskElapsedSummary, listTaskSheetMembers } from "@/lib/db/repos/task-sheets-switch"

export const metadata = {
  title: "Tareas",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/** Option shape the task form consumes (id + name only). */
type MemberOption = { id: string; name: string }

export default async function TasksPage() {
  const userId = await requireAuth()
  const user = await getUserById(userId)
  const isPm = user?.role === "pm"
  const [tasks, archivedTasks, globalMembers, pmUsers] = await Promise.all([
    getAllTasks(),
    getArchivedTasks(),
    listMembersGlobalWithPerson(),
    listUsersByRole("pm"),
  ])
  // Las archivadas viven en su sección propia; acá solo las activas.
  const activeTasks = tasks.filter((task) => !task.archivedAt)
  // Excluir los members de la PM: el selector de planilla lista TODOS los
  // users/members (cualquier célula, incluidos los supervisores), pero sin la
  // cuenta de Project Manager.
  const pmUserIds = new Set(pmUsers.map((pm) => pm.id))

  const allMemberOptions: MemberOption[] = globalMembers
    .filter((member) => !pmUserIds.has(member.userId))
    .map((member) => ({ id: member.id, name: member.displayName ?? member.name }))
  const memberByNameId = new Map(
    globalMembers.map((member) => [member.id, { id: member.id, name: member.displayName ?? member.name }]),
  )

  const sheetLinks = new Map<string, Awaited<ReturnType<typeof listTaskSheetMembers>>>()
  const elapsedSummaries = new Map<string, number | null>()
  // Edit form options per task: own members ∪ already-linked (cross-celula
  // links stay visible/editable; supervisors may only ADD their own people).
  const memberOptionsByTask = new Map<string, MemberOption[]>()
  for (const task of activeTasks) {
    if (task.sheetUrl) {
      const links = await listTaskSheetMembers(task.id)
      sheetLinks.set(task.id, links)
      const memberIds = links.map((l) => l.memberId)
      const summary = await getTaskElapsedSummary(task.id, memberIds)
      elapsedSummaries.set(task.id, summary.avgElapsedSeconds)
      const options = new Map(allMemberOptions.map((o) => [o.id, o]))
      for (const link of links) {
        const linked = memberByNameId.get(link.memberId)
        if (linked && !options.has(linked.id)) options.set(linked.id, linked)
      }
      memberOptionsByTask.set(task.id, [...options.values()])
    }
  }

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Operación"
        title="Tareas"
        description="Tareas centrales: cualquier supervisor ve y edita todas; la PM las observa en solo lectura. Con planilla vinculada, los conteos se importan solos."
      />

      {!isPm ? (
        <AppleCard>
          <AppleCardTitle>Nueva tarea</AppleCardTitle>
          <TaskForm members={allMemberOptions} />
        </AppleCard>
      ) : null}

      <AppleCard>
        <AppleCardTitle>Todas las tareas</AppleCardTitle>
        {tasks.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <CheckSquareIcon />
              </EmptyMedia>
              <EmptyTitle>Sin tareas aún</EmptyTitle>
            </EmptyHeader>
            <EmptyContent>
              <EmptyDescription>
                Creá la primera tarea arriba — si le pegás una planilla, el sistema importa los conteos automáticamente.
              </EmptyDescription>
            </EmptyContent>
          </Empty>
        ) : (
          <ul className="space-y-3">
            {activeTasks.map((task) => (
              <TaskItem
                key={task.id}
                task={task}
                members={memberOptionsByTask.get(task.id) ?? allMemberOptions}
                taskSheetMembers={sheetLinks.get(task.id)}
                avgElapsedSeconds={elapsedSummaries.get(task.id)}
                readOnly={isPm}
              />
            ))}
          </ul>
        )}
      </AppleCard>

      {archivedTasks.length > 0 ? (
        <AppleCard>
          <details className="group">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2">
              <AppleCardTitle>Archivadas ({archivedTasks.length})</AppleCardTitle>
              <ChevronDownIcon className="size-4 text-muted-foreground transition-transform group-open:rotate-180" aria-hidden />
            </summary>
            <ul className="mt-2 space-y-3">
              {archivedTasks.map((task) => (
                <TaskItem key={task.id} task={task} members={allMemberOptions} archived readOnly={isPm} />
              ))}
            </ul>
          </details>
        </AppleCard>
      ) : null}
    </div>
  )
}
