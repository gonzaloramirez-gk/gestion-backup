import { BarChart3Icon } from "lucide-react"
import Link from "next/link"

import { PageHeader } from "@/components/layout/page-header"
import {
  AppleCard,
  AppleCardDescription,
  AppleCardHeader,
  AppleCardTitle,
} from "@/components/feature/card"
import { InitiativeTimesHero } from "@/components/feature/analytics/times-hero"
import { InitiativeTimesRanking } from "@/components/feature/analytics/times-ranking"
import { InitiativeTimesTable } from "@/components/feature/analytics/times-table"
import { requireAuth } from "@/lib/auth-guard"
import { getInitiativeTimes } from "@/lib/services/initiative-times"
import { getUserById } from "@/lib/db/repos/users"
import { listActiveInitiatives } from "@/lib/db/repos/initiatives"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members"
import { getAllTasks } from "@/lib/services/tasks"
import { cn } from "@/lib/utils"

export const metadata = {
  title: "Analíticas",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

type Props = {
  searchParams: Promise<{ task?: string; schema?: string; celula?: string }>
}

/** Máximo de usuarios del ranking visual (la tabla va completa). */
const RANKING_LIMIT = 15

/**
 * Analíticas por iniciativa (S1–S6): una iniciativa a la vez — planilla o
 * plataforma — con el histórico de tiempos por usuario (bruto, bache,
 * justificado, neto) y su horario típico de inicio/fin. Server-first: la
 * selección viaja por URL (?task= / ?schema= / ?celula=) y el server
 * re-renderiza; el recorte por célula se aplica ANTES de los totales.
 */
export default async function AnalyticsPage({ searchParams }: Props) {
  const userId = await requireAuth()
  const user = await getUserById(userId)
  const params = await searchParams

  const [tasks, initiatives, members] = await Promise.all([
    getAllTasks(),
    listActiveInitiatives(),
    listMembersGlobalWithPerson(),
  ])
  const sheetTasks = tasks.filter((task) => task.sheetUrl)

  // Selección: ?schema= (plataforma) sobre ?task= (planilla); default = primera
  // planilla disponible, si no la primera iniciativa del catálogo.
  const selectedSchema = initiatives.find((row) => row.schema_id === params.schema) ?? null
  const selectedTask = sheetTasks.find((task) => task.id === params.task) ?? null
  const selection = selectedSchema
    ? { source: "supabase" as const, schemaId: selectedSchema.schema_id, taskId: null }
    : selectedTask
      ? { source: "sheet" as const, taskId: selectedTask.id, schemaId: null }
      : sheetTasks[0]
        ? { source: "sheet" as const, taskId: sheetTasks[0].id, schemaId: null }
        : initiatives[0]
          ? { source: "supabase" as const, schemaId: initiatives[0].schema_id, taskId: null }
          : null

  // Células del roster: el supervisor entra a la suya, la PM ve todas.
  const allCelulas = [...new Set(members.map((m) => m.celula).filter((c): c is string => Boolean(c)))].sort(
    (a, b) => a.localeCompare(b, "es"),
  )
  const defaultCelula = user?.role !== "pm" ? user?.celula ?? null : null
  const activeCelula = params.celula && allCelulas.includes(params.celula) ? params.celula : defaultCelula

  const times = selection
    ? await getInitiativeTimes({
        source: selection.source,
        taskId: selection.taskId,
        schemaId: selection.schemaId,
        celula: activeCelula,
        roster: members,
      })
    : null

  // Hrefs server-first: preservan la selección y la célula activas; una clave
  // en null la quita de la URL.
  const hrefWith = (override: { task?: string | null; schema?: string | null; celula?: string | null }) => {
    const sp = new URLSearchParams()
    const task = override.task !== undefined ? override.task : selection?.taskId ?? null
    const schema = override.schema !== undefined ? override.schema : selection?.schemaId ?? null
    const celula = override.celula !== undefined ? override.celula : activeCelula
    if (schema) sp.set("schema", schema)
    if (task) sp.set("task", task)
    if (celula) sp.set("celula", celula)
    const qs = sp.toString()
    return qs ? `/analytics?${qs}` : "/analytics"
  }

  const pillClass = (active: boolean) =>
    cn(
      "rounded-full px-3 py-1.5 text-sm font-medium transition-colors",
      active
        ? "bg-foreground text-background"
        : "bg-foreground/5 text-muted-foreground hover:bg-foreground/10 hover:text-foreground",
    )

  const rankingRows = (times?.users ?? []).slice(0, RANKING_LIMIT).map((row) => ({
    name: row.displayName,
    netoSeconds: row.netoSeconds,
  }))

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Analíticas"
        title="Tiempos por iniciativa"
        description="Histórico por usuario en cada iniciativa — planillas y plataforma: bruto, bache, justificado y neto, con el horario típico de inicio y fin."
      />

      {!selection ? (
        <div className="rounded-2xl border border-foreground/10 bg-background/70 p-10 text-center">
          <BarChart3Icon className="mx-auto size-10 text-muted-foreground" aria-hidden />
          <p className="mt-4 text-sm text-muted-foreground">
            No hay iniciativas todavía — creá una planilla o registrá una iniciativa de plataforma para ver sus tiempos.
          </p>
        </div>
      ) : (
        <>
          {/* Selector de iniciativa: planillas y plataforma en dos grupos. */}
          <div className="grid gap-3 lg:grid-cols-2">
            <AppleCard>
              <AppleCardHeader>
                <AppleCardTitle>Planillas</AppleCardTitle>
              </AppleCardHeader>
              {sheetTasks.length === 0 ? (
                <p className="text-sm text-muted-foreground">Sin planillas vinculadas.</p>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {sheetTasks.map((task) => (
                    <Link
                      key={task.id}
                      href={hrefWith({ task: task.id, schema: null })}
                      className={pillClass(selection.source === "sheet" && selection.taskId === task.id)}
                    >
                      {task.title}
                    </Link>
                  ))}
                </div>
              )}
            </AppleCard>
            <AppleCard>
              <AppleCardHeader>
                <AppleCardTitle>Plataforma</AppleCardTitle>
              </AppleCardHeader>
              {initiatives.length === 0 ? (
                <p className="text-sm text-muted-foreground">Sin iniciativas registradas.</p>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {initiatives.map((initiative) => (
                    <Link
                      key={initiative.schema_id}
                      href={hrefWith({ schema: initiative.schema_id, task: null })}
                      className={pillClass(selection.source === "supabase" && selection.schemaId === initiative.schema_id)}
                    >
                      {initiative.name}
                    </Link>
                  ))}
                </div>
              )}
            </AppleCard>
          </div>

          {/* Filtro por célula (default: la del supervisor; la PM ve todas). */}
          {allCelulas.length > 1 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-sm font-medium text-muted-foreground">Célula:</span>
              {user?.role === "pm" ? (
                <Link href={hrefWith({ celula: null })} className={pillClass(!activeCelula)}>
                  Todas
                </Link>
              ) : null}
              {allCelulas.map((celula) => (
                <Link key={celula} href={hrefWith({ celula })} className={pillClass(activeCelula === celula)}>
                  {celula}
                </Link>
              ))}
            </div>
          ) : null}

          {times && times.users.length > 0 ? (
            <>
              <InitiativeTimesHero totals={times.totals} source={times.source} />
              <AppleCard>
                <AppleCardHeader>
                  <div>
                    <AppleCardTitle>Por usuario</AppleCardTitle>
                    <AppleCardDescription>
                      Ranking por tiempo neto (top {Math.min(RANKING_LIMIT, times.users.length)}) y detalle completo.
                    </AppleCardDescription>
                  </div>
                </AppleCardHeader>
                <InitiativeTimesRanking rows={rankingRows} />
                {times.users.length > RANKING_LIMIT ? (
                  <p className="text-xs text-muted-foreground">
                    y {times.users.length - RANKING_LIMIT} usuarios más en la tabla.
                  </p>
                ) : null}
                <InitiativeTimesTable rows={times.users} />
              </AppleCard>
            </>
          ) : (
            <AppleCard>
              <AppleCardHeader>
                <AppleCardTitle>Sin datos</AppleCardTitle>
                <AppleCardDescription>
                  Esta iniciativa (y célula) todavía no tiene tiempos persistidos — se completan con el próximo sync.
                </AppleCardDescription>
              </AppleCardHeader>
            </AppleCard>
          )}
        </>
      )}
    </div>
  )
}
