import { BarChart3Icon } from "lucide-react"

import { PageHeader } from "@/components/layout/page-header"
import { AnalyticsDashboard } from "@/components/feature/analytics-dashboard"
import { requireAuth } from "@/lib/auth-guard"
import { getUserById } from "@/lib/db/repos/users"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members"
import { getAllTasks } from "@/lib/services/tasks"
import { getTaskAnalytics } from "@/lib/services/analytics"

export const metadata = {
  title: "Analíticas",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

type Props = {
  searchParams: Promise<{ task?: string }>
}

/**
 * Analíticas por tarea: evolución semanal, ritmo por hora, cobertura de
 * jornada y tareas colgadas. El selector cambia `?task=` y el server
 * re-renderiza con los datos de esa tarea (patrón server-first, sin fetch
 * de cliente). Requiere al menos una tarea con planilla vinculada.
 */
export default async function AnalyticsPage({ searchParams }: Props) {
  const userId = await requireAuth()
  const { task: taskParam } = await searchParams

  const [tasks, globalMembers] = await Promise.all([getAllTasks(), listMembersGlobalWithPerson()])
  const sheetTasks = tasks.filter((task) => task.sheetUrl)

  // Primera tarea con planilla como default cuando no hay ?task=.
  const selectedId = sheetTasks.some((t) => t.id === taskParam)
    ? taskParam!
    : (sheetTasks[0]?.id ?? null)

  // Resolución GLOBAL de nombres: la cobertura consulta stats de TODAS las
  // células de la tarea (tareas generales) — el roster per-tenant dejaría
  // "Miembro eliminado" para la gente de otros supervisores.
  const analytics = selectedId ? await getTaskAnalytics(selectedId, globalMembers) : null

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Analíticas"
        title="Datos de las planillas"
        description="Evolución semanal, ritmo por hora, cobertura de jornada y tareas colgadas — todo calculado desde los datos que ya sincroniza la app."
      />

      {!analytics ? (
        <div className="rounded-2xl border border-foreground/10 bg-background/70 p-10 text-center">
          <BarChart3Icon className="mx-auto size-10 text-muted-foreground" aria-hidden />
          <p className="mt-4 text-sm text-muted-foreground">
            No hay tareas con planilla vinculada todavía — creá una tarea con URL de Google Sheets para ver analíticas.
          </p>
        </div>
      ) : (
        <AnalyticsDashboard
          tasks={sheetTasks.map((t) => ({ id: t.id, title: t.title }))}
          selectedTaskId={selectedId!}
          analytics={analytics}
        />
      )}
    </div>
  )
}
