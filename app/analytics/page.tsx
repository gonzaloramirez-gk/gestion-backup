import { BarChart3Icon } from "lucide-react"
import Link from "next/link"

import { PageHeader } from "@/components/layout/page-header"
import { AnalyticsDashboard } from "@/components/feature/analytics-dashboard"
import { requireAuth } from "@/lib/auth-guard"
import { daysFromNow, todayISO } from "@/lib/domain/date"
import { getUserById } from "@/lib/db/repos/users-switch"
import { listInitiatives } from "@/lib/db/repos/initiatives-switch"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch"
import { getAllTasks } from "@/lib/services/tasks"
import { getInitiativeAnalytics, getTaskAnalytics } from "@/lib/services/analytics"
import { cn } from "@/lib/utils"

export const metadata = {
  title: "Analíticas",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

type Props = {
  searchParams: Promise<{ task?: string; celula?: string; schema?: string }>
}

/**
 * Analíticas por tarea: evolución semanal, ritmo por hora, cobertura de
 * jornada y tareas colgadas. El selector cambia `?task=` y el server
 * re-renderiza con los datos de esa tarea (patrón server-first, sin fetch
 * de cliente). Requiere al menos una tarea con planilla vinculada.
 *
 * Panel plataforma (Supabase): card de iniciativas al pie, independiente de
 * la tarea de planilla. `?schema=` filtra el card a una iniciativa; la
 * ventana es fija (últimos 30 días) — el selector de tarea/célula es de las
 * planillas y no la comparte.
 */
export default async function AnalyticsPage({ searchParams }: Props) {
  const userId = await requireAuth()
  const user = await getUserById(userId)
  const { task: taskParam, celula: celulaParam, schema: schemaParam } = await searchParams

  const [tasks, globalMembers, initiatives] = await Promise.all([
    getAllTasks(),
    listMembersGlobalWithPerson(),
    listInitiatives(),
  ])
  const sheetTasks = tasks.filter((task) => task.sheetUrl)

  // Primera tarea con planilla como default cuando no hay ?task=.
  const selectedId = sheetTasks.some((t) => t.id === taskParam)
    ? taskParam!
    : (sheetTasks[0]?.id ?? null)

  // Células presentes en el roster global (para el selector). El supervisor
  // ve SU célula por default; la PM ve todas y puede recortar por célula.
  const allCelulas = [...new Set(globalMembers.map((m) => m.celula).filter((c): c is string => Boolean(c)))].sort((a, b) =>
    a.localeCompare(b, "es"),
  )
  const defaultCelula = user?.role !== "pm" ? user?.celula ?? null : null
  const activeCelula = celulaParam && allCelulas.includes(celulaParam) ? celulaParam : defaultCelula

  // Resolución GLOBAL de nombres: la cobertura consulta stats de TODAS las
  // células de la tarea (tareas generales) — el roster per-tenant dejaría
  // "Miembro eliminado" para la gente de otros supervisores.
  const analytics = selectedId ? await getTaskAnalytics(selectedId, globalMembers, activeCelula) : null

  // Panel plataforma: schema validado contra el catálogo (un schema invalid
  // cae a "Todas" en vez de mostrar un panel vacío engañoso). Fetch solo
  // cuando hay tarea de planilla que mostrar (el card vive en el dashboard).
  const selectedSchemaId = initiatives.some((i) => i.schema_id === schemaParam) ? schemaParam! : null
  const initiativeAnalytics = selectedId
    ? await getInitiativeAnalytics(daysFromNow(-29), todayISO(), selectedSchemaId)
    : null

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
        <>
          {/* Filtro por célula — default: la célula del supervisor que mira */}
          {allCelulas.length > 1 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-sm font-medium text-muted-foreground">Célula:</span>
              {user?.role === "pm" ? (
                <Link
                  href={`/analytics?task=${selectedId}`}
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
              {allCelulas.map((c) => (
                <Link
                  key={c}
                  href={`/analytics?task=${selectedId}&celula=${encodeURIComponent(c)}`}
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
          <AnalyticsDashboard
            tasks={sheetTasks.map((t) => ({ id: t.id, title: t.title }))}
            selectedTaskId={selectedId!}
            analytics={analytics}
            celula={activeCelula}
            initiativePanel={
              initiativeAnalytics && initiatives.length > 0
                ? {
                    catalog: initiatives.map((i) => ({ schemaId: i.schema_id, name: i.name })),
                    selectedSchemaId,
                    analytics: initiativeAnalytics,
                  }
                : null
            }
          />
        </>
      )}
    </div>
  )
}
