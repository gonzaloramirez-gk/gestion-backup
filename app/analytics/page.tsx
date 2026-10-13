import { BarChart3Icon } from "lucide-react"
import Link from "next/link"

import { PageHeader } from "@/components/layout/page-header"
import {
  AppleCard,
  AppleCardDescription,
  AppleCardHeader,
  AppleCardTitle,
} from "@/components/feature/card"
import { InitiativePicker } from "@/components/feature/analytics/initiative-picker"
import { InitiativeTimesArea } from "@/components/feature/analytics/times-area"
import { InitiativeTimesHero } from "@/components/feature/analytics/times-hero"
import { InitiativeTimesRanking } from "@/components/feature/analytics/times-ranking"
import { InitiativeTimesTable } from "@/components/feature/analytics/times-table"
import { Input } from "@/components/ui/input"
import { requireAuth } from "@/lib/auth-guard"
import { getInitiativeTimes } from "@/lib/services/initiative-times"
import { getUserById } from "@/lib/db/repos/users"
import { listActiveInitiatives } from "@/lib/db/repos/initiatives"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members"
import { getAllTasks } from "@/lib/services/tasks"
import { addDays, resolveDateRange, todayISO } from "@/lib/domain/date"
import { cn } from "@/lib/utils"

export const metadata = {
  title: "Analíticas",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

type Props = {
  searchParams: Promise<{
    task?: string
    schema?: string
    celula?: string
    desde?: string
    hasta?: string
    fecha?: string
  }>
}

/** Máximo de usuarios del ranking visual (la tabla va completa). */
const RANKING_LIMIT = 15

/** "YYYY-MM-DD" → "DD/MM" (labels del rango). */
function shortDate(iso: string): string {
  const [, month, day] = iso.split("-")
  return `${day}/${month}`
}

/**
 * Analíticas por iniciativa y por fecha (S1–S9): una iniciativa a la vez —
 * planilla o plataforma — con los tiempos por usuario del RANGO elegido
 * (default hoy): bruto, bache, justificado, neto y horario típico de
 * inicio/fin, la serie diaria y el ranking. Server-first: la selección viaja
 * por URL (?task=/?schema=/?celula=/¿desde=/¿hasta=) y el server
 * re-renderiza; el recorte por célula se aplica ANTES de los totales.
 */
export default async function AnalyticsPage({ searchParams }: Props) {
  const userId = await requireAuth()
  const user = await getUserById(userId)
  const params = await searchParams
  const range = resolveDateRange(params)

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
        range,
        roster: members,
      })
    : null

  // Hrefs server-first: preservan selección + célula + rango.
  const hrefWith = (override: {
    task?: string | null
    schema?: string | null
    celula?: string | null
    desde?: string
    hasta?: string
  }) => {
    const sp = new URLSearchParams()
    const task = override.task !== undefined ? override.task : selection?.taskId ?? null
    const schema = override.schema !== undefined ? override.schema : selection?.schemaId ?? null
    const celula = override.celula !== undefined ? override.celula : activeCelula
    if (schema) sp.set("schema", schema)
    if (task) sp.set("task", task)
    if (celula) sp.set("celula", celula)
    sp.set("desde", override.desde ?? range.desde)
    sp.set("hasta", override.hasta ?? range.hasta)
    return `/analytics?${sp.toString()}`
  }

  const pickerOptions = [
    ...sheetTasks.map((task) => ({
      key: `task:${task.id}`,
      name: task.title,
      group: "Planillas" as const,
      href: hrefWith({ task: task.id, schema: null }),
    })),
    ...initiatives.map((initiative) => ({
      key: `schema:${initiative.schema_id}`,
      name: initiative.name,
      group: "Plataforma" as const,
      href: hrefWith({ schema: initiative.schema_id, task: null }),
    })),
  ]
  const selectedKey = selection
    ? selection.source === "sheet"
      ? `task:${selection.taskId}`
      : `schema:${selection.schemaId}`
    : null

  const rangeLabel =
    range.desde === range.hasta ? shortDate(range.desde) : `${shortDate(range.desde)} → ${shortDate(range.hasta)}`
  const today = todayISO()
  const presets = [
    { label: "Hoy", desde: today, hasta: today },
    { label: "7 días", desde: addDays(today, -6), hasta: today },
    { label: "30 días", desde: addDays(today, -29), hasta: today },
  ]

  const pillClass = (active: boolean) =>
    cn(
      "rounded-full px-3 py-1.5 text-sm font-medium transition-colors",
      active
        ? "bg-foreground text-background"
        : "bg-foreground/5 text-muted-foreground hover:bg-foreground/10 hover:text-foreground",
    )

  const presetClass = (active: boolean) =>
    cn(
      "rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
      active
        ? "bg-foreground text-background"
        : "bg-foreground/5 text-muted-foreground hover:bg-foreground/10 hover:text-foreground",
    )

  const rankingRows = (times?.users ?? []).slice(0, RANKING_LIMIT).map((row) => ({
    name: row.displayName,
    netoSeconds: row.netoSeconds,
  }))
  const hasData = (times?.users.length ?? 0) > 0

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Analíticas"
        title="Tiempos por iniciativa"
        description="Tiempos por usuario y por fecha en cada iniciativa — planillas y plataforma: bruto, bache, justificado y neto, con el horario típico de inicio y fin."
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
          {/* Controles: iniciativa (con buscador) + rango desde/hasta. */}
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium text-muted-foreground">Iniciativa:</span>
              <InitiativePicker options={pickerOptions} selectedKey={selectedKey} />
            </div>
            <div className="flex flex-wrap items-end gap-2">
              <div className="flex items-center gap-1.5">
                {presets.map((preset) => (
                  <Link
                    key={preset.label}
                    href={hrefWith({ desde: preset.desde, hasta: preset.hasta })}
                    className={presetClass(range.desde === preset.desde && range.hasta === preset.hasta)}
                  >
                    {preset.label}
                  </Link>
                ))}
              </div>
              <form method="get" action="/analytics" className="flex items-end gap-2">
                {selection.schemaId ? <input type="hidden" name="schema" value={selection.schemaId} /> : null}
                {selection.taskId ? <input type="hidden" name="task" value={selection.taskId} /> : null}
                {activeCelula ? <input type="hidden" name="celula" value={activeCelula} /> : null}
                <label className="flex flex-col gap-0.5 text-[11px] font-medium text-muted-foreground">
                  Desde
                  <Input type="date" name="desde" defaultValue={range.desde} className="h-8 w-[142px]" />
                </label>
                <label className="flex flex-col gap-0.5 text-[11px] font-medium text-muted-foreground">
                  Hasta
                  <Input type="date" name="hasta" defaultValue={range.hasta} className="h-8 w-[142px]" />
                </label>
                <button
                  type="submit"
                  className="h-8 rounded-full bg-foreground px-3.5 text-sm font-medium text-background transition-colors hover:bg-foreground/90"
                >
                  Ver
                </button>
              </form>
            </div>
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

          {times && hasData ? (
            <>
              <InitiativeTimesHero totals={times.totals} source={times.source} rangeLabel={rangeLabel} />

              <AppleCard>
                <AppleCardHeader>
                  <div>
                    <AppleCardTitle>Por día</AppleCardTitle>
                    <AppleCardDescription>
                      Neto, bache y justificado de cada día del rango ({rangeLabel}), en minutos.
                    </AppleCardDescription>
                  </div>
                </AppleCardHeader>
                <InitiativeTimesArea series={times.series} />
              </AppleCard>

              <AppleCard>
                <AppleCardHeader>
                  <div>
                    <AppleCardTitle>Por usuario</AppleCardTitle>
                    <AppleCardDescription>
                      Ranking por tiempo neto (top {Math.min(RANKING_LIMIT, times.users.length)}) y detalle del rango.
                    </AppleCardDescription>
                  </div>
                </AppleCardHeader>
                <InitiativeTimesRanking rows={rankingRows} />
                {times.users.length > RANKING_LIMIT ? (
                  <p className="text-xs text-muted-foreground">
                    y {times.users.length - RANKING_LIMIT} usuarios más en la tabla.
                  </p>
                ) : null}
                <InitiativeTimesTable rows={times.users} totals={times.totals} />
              </AppleCard>
            </>
          ) : (
            <AppleCard>
              <AppleCardHeader>
                <AppleCardTitle>Sin datos</AppleCardTitle>
                <AppleCardDescription>
                  No hay tiempos registrados para esta iniciativa (y célula) entre {rangeLabel} — probá otro rango o
                  esperá al próximo sync.
                </AppleCardDescription>
              </AppleCardHeader>
            </AppleCard>
          )}
        </>
      )}
    </div>
  )
}
