"use client"

/**
 * Vista de /seguimiento — client SOLO visual: recibe el reporte ya agregado
 * del service (server-first) y renderiza filtros, KPIs, "Día en línea"
 * (timelines por miembro), tabla con drill-down, gráficos estilo PM
 * (mono-rounded-*) y bucket sin vincular.
 *
 * Filtros server-first (patrón pm-dashboard/view): el form GET y los tabs
 * cambian searchParams (?desde=?hasta=&schema=) y el server re-renderiza. El botón
 * "Actualizar" revalida la ruta (lee de nuevo la DB local; el sync real
 * contra la RPC viene después).
 *
 * Copy: "peor" nunca se dice — es orden + flags ("Focos de hoy",
 * "Necesitan atención").
 */
import { useRouter } from "next/navigation"
import { useState, useTransition } from "react"
import { AlertTriangleIcon, CalendarClockIcon, ChevronDownIcon, ChevronRightIcon, RefreshCwIcon } from "lucide-react"
import { toast } from "sonner"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { PM_SEMANTIC } from "@/components/feature/pm-dashboard/mono-charts"
import { Card, CardContent } from "@/components/ui/card"
import { MonoRoundedBarChart } from "@/components/ui/mono-rounded-bar"
import { MonoRoundedDonutChart } from "@/components/ui/mono-rounded-donut"
import { MonoRoundedKpiCardChart } from "@/components/ui/mono-rounded-kpi"
import { MonoRoundedStackedBarChart } from "@/components/ui/mono-rounded-stacked-bar"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { cn } from "@/lib/utils"
import type { DayTimelineSeverity } from "@/lib/domain/seguimiento"
import type { SupervisorDailyReport, SupervisorRangeReport } from "@/lib/services/seguimiento"
import { formatArgTime, formatDuration, formatLongDate, memberFlags, truncateLabel } from "./format"
import { MemberDayDialog } from "./member-dialog"
import { MemberTimeline } from "./member-timeline"

export type SeguimientoFiltersProps = {
  desde: string
  hasta: string
  /** Siempre concreto (schema_id o task id); "" solo en empty sin iniciativas. */
  schema: string
  /** Célula seleccionada (null = sin filtro explícito). */
  celula: string | null
  /** Base path del form GET (default /seguimiento; PM usa /pm/seguimiento). */
  basePath?: string
  /** PM read-only: oculta el botón Actualizar (sync solo supervisor). */
  readOnly?: boolean
}

export type SeguimientoReportProps = {
  report: SupervisorDailyReport
  /** true = la iniciativa seleccionada tuvo entregas ese día (scoped, no global). */
  hasMovement: boolean
  fecha: string
  /** Siempre concreto: el reporte/KPIs/timelines/dialog/refresh van scoped. */
  schema: string
  /** Célula seleccionada (null = roster propio, sin célula). */
  celula: string | null
  /** Célula del supervisor (null = sin célula / vista PM). */
  ownCelula: string | null
  /** Miembros de TODAS las células (deduplicados) para el vínculo manual. */
  linkTargets: Array<{ personId: string; displayName: string; celula: string | null }>
  /** PM read-only: oculta los formularios de vínculo manual (sin actions). */
  readOnly?: boolean
}

function shortName(name: string): string {
  return truncateLabel(name)
}

function RefreshButton({ schema }: { schema: string }) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={pending}
      onClick={() =>
        startTransition(async () => {
          const { refreshSeguimientoAction } = await import("@/app/seguimiento/actions")
          const result = await refreshSeguimientoAction(schema)
          if (!result.ok) {
            toast.error(result.error)
          } else if (result.errors.length > 0) {
            const detail = result.errors
              .map((e) => `${e.name ?? e.schemaId}: ${e.error}`)
              .join(" · ")
            toast.warning(`Sincronizadas ${result.synced} (${result.upserted} nuevas), con errores: ${detail}`)
          } else {
            toast.success(`Sincronizadas ${result.synced} entregas (${result.upserted} nuevas)`)
          }
          router.refresh()
        })
      }
      className="gap-1.5"
    >
      <RefreshCwIcon className={`size-3.5 ${pending ? "animate-spin" : ""}`} aria-hidden />
      {pending ? "Actualizando…" : "Actualizar"}
    </Button>
  )
}

/**
 * Vínculo manual de UN usuario sin vincular: UN solo combo con buscador
 * adentro (miembros de todas las células) + "Vincular". Persiste
 * rpc_username→personId (server action con auth de supervisor, revalida
 * /seguimiento preservando ?schema= vía router.refresh) — el reporte lo
 * consulta primero y la fila desaparece del bucket.
 */
function LinkUnlinkedForm({
  rpcUsername,
  targets,
}: {
  rpcUsername: string
  targets: Array<{ personId: string; displayName: string; celula: string | null }>
}) {
  const router = useRouter()
  const [personId, setPersonId] = useState("")
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [pending, startTransition] = useTransition()

  function submit() {
    if (!personId) {
      toast.error("Elegí a quién vincular")
      return
    }
    startTransition(async () => {
      const { linkRpcUserAction } = await import("@/app/seguimiento/actions")
      const result = await linkRpcUserAction(rpcUsername, personId)
      if (result.ok) toast.success(`"${rpcUsername}" vinculado`)
      else toast.error(result.error)
      router.refresh()
    })
  }

  if (targets.length === 0) {
    return <p className="text-xs text-muted-foreground">Sin miembros para vincular.</p>
  }

  const normalizedQuery = query.trim().toLowerCase()
  const visibleTargets =
    normalizedQuery === ""
      ? targets
      : targets.filter(
          (target) =>
            target.displayName.toLowerCase().includes(normalizedQuery) ||
            (target.celula ?? "").toLowerCase().includes(normalizedQuery),
        )
  const selected = targets.find((target) => target.personId === personId) ?? null

  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="relative min-w-40 flex-1">
        <button
          type="button"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-label={`Vincular ${rpcUsername} a`}
          onClick={() => setOpen((value) => !value)}
          disabled={pending}
          className="flex h-8 w-full items-center justify-between gap-2 rounded-md border border-input bg-transparent px-3 text-sm shadow-xs transition-colors outline-none hover:bg-muted/40 focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-50"
        >
          <span className="truncate text-muted-foreground">
            {selected ? <span className="text-foreground">{selected.displayName}</span> : "Buscar y vincular…"}
          </span>
          <ChevronDownIcon className="size-4 shrink-0 opacity-60" aria-hidden />
        </button>
        {open ? (
          <>
            <button
              type="button"
              aria-hidden
              tabIndex={-1}
              onClick={() => setOpen(false)}
              className="fixed inset-0 z-10 cursor-default"
            />
            <div
              role="listbox"
              aria-label={`Personas para vincular ${rpcUsername}`}
              className="absolute z-20 mt-1 max-h-56 w-full overflow-auto rounded-xl border border-foreground/10 bg-popover p-1 shadow-lg"
            >
              <Input
                autoFocus
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") setOpen(false)
                }}
                placeholder="Buscar persona…"
                aria-label="Buscar persona"
                className="h-8"
              />
              {visibleTargets.length === 0 ? (
                <p className="px-2 py-2 text-xs text-muted-foreground">Sin resultados</p>
              ) : (
                visibleTargets.map((target) => (
                  <button
                    key={target.personId}
                    type="button"
                    role="option"
                    aria-selected={target.personId === personId}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      setPersonId(target.personId)
                      setOpen(false)
                    }}
                    className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-muted"
                  >
                    <span className="truncate">{target.displayName}</span>
                    {target.celula ? (
                      <span className="shrink-0 text-[11px] text-muted-foreground">{target.celula}</span>
                    ) : null}
                  </button>
                ))
              )}
            </div>
          </>
        ) : null}
      </div>
      <Button type="button" size="sm" disabled={pending || !personId} onClick={submit}>
        {pending ? "Vinculando…" : "Vincular"}
      </Button>
    </div>
  )
}

/**
 * Fila ÚNICA de filtros (server-first, form GET): rango desde/hasta +
 * Actualizar. El filtro por iniciativa vive en las pills (InitiativePills,
 * ?schema= server-driven) y las pills de célula viven DEBAJO de la
 * iniciativa seleccionada (dependientes, server-driven vía ?celula=) — acá
 * no se repiten para no duplicar filas. Rango/célula/iniciativa filtran el
 * reporte. Actualizar revalida la ruta → refresca AMBAS fuentes en el mismo
 * render (botón único).
 */
export function SeguimientoFilters({
  desde,
  hasta,
  schema,
  celula,
  basePath = "/seguimiento",
  readOnly = false,
}: SeguimientoFiltersProps) {
  return (
    <form method="get" action={basePath} className="flex flex-wrap items-end gap-3">
      <div className="space-y-1.5">
        <Label htmlFor="desde" className="text-xs text-muted-foreground">
          Desde
        </Label>
        <Input type="date" id="desde" name="desde" defaultValue={desde} className="w-40" />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="hasta" className="text-xs text-muted-foreground">
          Hasta
        </Label>
        <Input type="date" id="hasta" name="hasta" defaultValue={hasta} className="w-40" />
      </div>
      {schema ? <input type="hidden" name="schema" value={schema} /> : null}
      {celula ? <input type="hidden" name="celula" value={celula} /> : null}
      <Button type="submit" size="sm">
        Actualizar
      </Button>
      <span className="ml-auto">
        {/* Scoped-only: en vacío no hay iniciativa seleccionada y el refresh
            global (todas) ya no existe — sin selección no hay qué refrescar.
            En readOnly (PM) no hay sync: el botón es solo supervisor. */}
        {schema && !readOnly ? <RefreshButton schema={schema} /> : null}
      </span>
    </form>
  )
}

export function SeguimientoReport({
  report,
  hasMovement,
  fecha,
  schema,
  celula,
  ownCelula,
  linkTargets,
  readOnly = false,
}: SeguimientoReportProps) {
  const [drilldownKey, setDrilldownKey] = useState<string | null>(null)
  const drilldownMember = drilldownKey ? report.ranked.find((r) => r.key === drilldownKey) : undefined

  const isOwn = celula !== null && celula === ownCelula
  const celulaLabel = celula === null ? "Mi equipo" : isOwn ? "Mi célula" : celula

  const totalTareas = report.ranked.reduce((acc, r) => acc + r.stats.tareas, 0)
  const withDeliveries = report.ranked.filter((r) => !r.sinEntregas)
  const weightedAvg =
    totalTareas === 0
      ? null
      : report.ranked.reduce((acc, r) => acc + (r.stats.promedio ?? 0) * r.stats.tareas, 0) / totalTareas
  const totalBaches = report.ranked.reduce((acc, r) => acc + r.stats.baches, 0)
  // KPI "En cero": el reporte NO lista a quienes no trabajaron (regla: 1 tarea
  // para mostrarse) pero los CUENTA — señal útil, no lista.
  const zerosCount = report.zeroCount

  const tasksChart = report.ranked.map((r) => ({ label: shortName(r.stats.displayName), value: r.stats.tareas }))
  // Tiempo total en tarea por miembro (suma de duraciones ganadoras =
  // promedio × tareas): menos trabajo primero, el foco en rojo.
  const workChart = [...report.ranked]
    .map((r) => ({
      label: shortName(r.stats.displayName),
      value: Math.round((r.stats.promedio ?? 0) * r.stats.tareas),
    }))
    .sort((a, b) => a.value - b.value)

  // Stacked "Trabajo vs baches": top 8 con entregas en el orden del ranking
  // (peor-primero), valores en MINUTOS — el tooltip los humaniza.
  const stackedMembers = withDeliveries.slice(0, 8)
  const stackedData = stackedMembers.map((m) => {
    const tl = report.timelines[m.key]
    return {
      miembro: truncateLabel(m.stats.displayName, 14),
      trabajo: Math.round((tl?.totals.workSeconds ?? 0) / 60),
      baches: Math.round((tl?.totals.gapSeconds ?? 0) / 60),
    }
  })

  // Donut "Distribución de baches": minutos por severidad sumando TODAS las
  // timelines del día (los segmentos se filtran si su bucket es 0, el color
  // se mapea por severidad ANTES del filtro para no correrse de índice).
  const gapBuckets: Record<DayTimelineSeverity, number> = { micro: 0, descanso: 0, "descanso-largo": 0 }
  for (const member of report.ranked) {
    const tl = report.timelines[member.key]
    if (!tl) continue
    for (const gap of tl.gaps) gapBuckets[gap.severity] += gap.seconds
  }
  const donutSegments = [
    { name: "Pausa corta", value: gapBuckets.micro, color: "color-mix(in srgb, var(--muted-foreground) 50%, transparent)" },
    { name: "Descanso", value: gapBuckets.descanso, color: "#f59e0b" },
    { name: "Descanso largo", value: gapBuckets["descanso-largo"], color: "#ef4444" },
  ]
    .map((s) => ({ ...s, value: Math.round(s.value / 60) }))
    .filter((s) => s.value > 0)
  const donutData = donutSegments.map(({ name, value }) => ({ name, value }))
  const donutColors = donutSegments.map((s) => s.color)

  const kpis = [
    { label: "Tareas hoy", value: String(totalTareas), hint: celulaLabel.toLowerCase(), tone: "default" as const },
    { label: "Tiempo promedio", value: formatDuration(weightedAvg), hint: "por tarea", tone: "default" as const },
    { label: "Bache total", value: formatDuration(totalBaches), hint: "sin entregas", tone: "default" as const },
    {
      label: "En cero",
      value: String(zerosCount),
      hint: "necesitan atención",
      tone: zerosCount > 0 ? ("danger" as const) : ("default" as const),
    },
  ]

  // Umbral de scroll de los timelines: una célula típica entra sin scroll;
  // por arriba de 8 miembros la sección se acota para no empujar el resto.
  const timelineList = (
    <div className="space-y-3">
      {report.ranked.map((member) => {
        const timeline = report.timelines[member.key] ?? null
        return (
          <button
            key={member.key}
            type="button"
            onClick={() => setDrilldownKey(member.key)}
            className="block w-full cursor-pointer rounded-xl p-3 text-left ring-1 ring-foreground/5 transition-colors hover:bg-foreground/[0.03] hover:ring-foreground/10"
          >
            <p className="mb-2 flex items-center justify-between gap-2 text-sm font-medium text-foreground">
              <span>{member.stats.displayName}</span>
              <ChevronRightIcon className="size-4 text-muted-foreground/60" aria-hidden />
            </p>
            {/* ranked solo trae miembros con >= 1 tarea → timeline garantizada
                (buildDailyReport filtra los ceros; el timeline es null solo sin
                entregas). */}
            {timeline ? <MemberTimeline timeline={timeline} artDate={fecha} compact /> : null}
          </button>
        )
      })}
    </div>
  )

  return (
    <div className="space-y-6">
      {/* Aviso sutil de feriado (mismo lenguaje que el banner de vacaciones) */}
      {report.holiday ? (
        <div className="flex items-start gap-3 rounded-xl bg-amber-500/10 p-4 ring-1 ring-amber-500/25">
          <CalendarClockIcon
            className="mt-0.5 size-4 shrink-0 text-amber-600/80 dark:text-amber-400/80"
            aria-hidden
          />
          <div>
            <p className="text-sm font-medium text-foreground">Feriado: {report.holiday.name}</p>
            <p className="mt-0.5 text-sm text-muted-foreground">
              Los baches de este día pueden explicarse por el día no laborable.
            </p>
          </div>
        </div>
      ) : null}

      {!hasMovement ? (
        <AppleCard>
          <p className="py-6 text-center text-sm text-muted-foreground">
            Sin movimiento para esta iniciativa este día — todavía no hay entregas registradas.
          </p>
        </AppleCard>
      ) : report.ranked.length === 0 ? (
        <AppleCard>
          <p className="py-6 text-center text-sm text-muted-foreground">
            {report.zeroCount > 0
              ? "Nadie del equipo entregó todavía este día — el ranking aparece con la primera tarea."
              : isOwn || celula === null
                ? "Todavía no tenés miembros en tu equipo — agregalos para empezar el seguimiento."
                : `${celula} todavía no tiene miembros con seguimiento.`}
          </p>
        </AppleCard>
      ) : (
        <>
          {/* KPIs estilo PM (mono-rounded-kpi): sin sparkline — el reporte es
              un día agregado, no hay serie temporal que inventar. Fila de 4
              (2×2 en pantallas chicas). */}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {kpis.map((kpi) => (
              <Card key={kpi.label} size="sm">
                <CardContent>
                  <MonoRoundedKpiCardChart
                    label={kpi.label}
                    value={kpi.value}
                    hint={kpi.hint}
                    data={[]}
                    tone={kpi.tone}
                  />
                </CardContent>
              </Card>
            ))}
          </div>

          {/* Bento (lg): grilla de 3 columnas. La capa visual principal
              ("Día en línea") ocupa TODO el ancho de la primera fila; la zona
              roja ("Focos de hoy", 1 col) acompaña a "Trabajo vs baches"
              (2 col) en la segunda fila. */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            {/* Día en línea: timeline por miembro (verde trabajo, ámbar/rojo
                baches), peor-primero, TODOS los miembros con ≥1 tarea del día.
                Fila clickeable → drill-down completo. */}
            <AppleCard className="flex flex-col overflow-hidden lg:col-span-3 lg:h-[528px]">
              <AppleCardHeader>
                <div>
                  <AppleCardTitle>Día en línea</AppleCardTitle>
                  <AppleCardDescription>
                    Cómo usó el día cada miembro: verde es trabajo, amarillo pausas, rojo baches largos — tocá una
                    fila para el detalle.
                  </AppleCardDescription>
                </div>
              </AppleCardHeader>
              <ScrollArea className="min-h-0 max-h-full flex-1 pr-3">{timelineList}</ScrollArea>
            </AppleCard>

            {/* Tabla general (peor → mejor, el orden del reporte) — zona roja
                al lado de la capa visual, patrón pm-dashboard */}
            <AppleCard className="flex flex-col overflow-hidden lg:h-[528px]">
              <div className="flex items-center gap-2.5">
                <span
                  className={cn(
                    "flex size-8 shrink-0 items-center justify-center rounded-lg",
                    zerosCount > 0
                      ? "bg-destructive/10 text-destructive"
                      : "bg-amber-500/10 text-amber-600 dark:text-amber-400",
                  )}
                >
                  <AlertTriangleIcon className="size-4" aria-hidden />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-foreground">Focos de hoy</p>
                  <p className="text-xs leading-snug text-muted-foreground">
                    Ordenada por atención necesaria — tocá un nombre para ver sus tareas.
                  </p>
                </div>
                <Badge
                  variant={zerosCount > 0 ? "destructive" : "outline"}
                  className={cn("shrink-0 tabular-nums", zerosCount === 0 && "text-amber-600 dark:text-amber-400")}
                >
                  {report.ranked.length}
                </Badge>
              </div>
              <ScrollArea className="min-h-0 max-h-full flex-1 [&>[data-slot=scroll-area-viewport]]:overflow-x-hidden [&>[data-slot=scroll-area-viewport]]:pb-1">
                <div className="overflow-x-auto pr-4 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                  <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-muted-foreground">
                    <th className="py-2 pr-3 font-medium">Miembro</th>
                    <th className="py-2 pr-3 text-right font-medium">Tareas</th>
                    <th className="py-2 pr-3 text-right font-medium">Prom.</th>
                    <th className="hidden py-2 pr-3 text-right font-medium md:table-cell">Bache total</th>
                    <th className="hidden py-2 pr-3 text-right font-medium sm:table-cell">Última entrega</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-foreground/5">
                  {report.ranked.map((row) => {
                    const flags = memberFlags(row.stats)
                    const needsAttention = flags.length > 0
                    return (
                      <tr key={row.key}>
                        <td className="py-2.5 pr-3">
                          <button
                            type="button"
                            onClick={() => setDrilldownKey(row.key)}
                            className="cursor-pointer text-left font-medium text-foreground underline-offset-4 hover:underline"
                          >
                            {row.stats.displayName}
                          </button>
                        </td>
                        <td className="py-2.5 pr-3 text-right tabular-nums">{row.stats.tareas}</td>
                        <td
                          className={cn(
                            "py-2.5 pr-3 text-right tabular-nums",
                            needsAttention ? "font-semibold text-destructive" : "text-foreground",
                          )}
                        >
                          {formatDuration(row.stats.promedio)}
                        </td>
                        <td
                          className={cn(
                            "hidden py-2.5 pr-3 text-right tabular-nums md:table-cell",
                            needsAttention ? "font-semibold text-destructive" : "text-foreground",
                          )}
                        >
                          {formatDuration(row.stats.baches)}
                        </td>
                        <td className="hidden py-2.5 pr-3 text-right tabular-nums sm:table-cell">
                          {formatArgTime(row.stats.ultima)}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
                </div>
              </ScrollArea>
            </AppleCard>

            {/* Gráficos estilo PM (mono-rounded-*): stacked trabajo-vs-baches
                2 col + donut de baches 1 col; barras horizontales 2 col +
                1 col (Minutos en tarea con el ancho, Tareas al costado). */}
            <AppleCard className="lg:col-span-2">
              <AppleCardHeader>
                <div>
                  <AppleCardTitle>Trabajo vs baches</AppleCardTitle>
                  <AppleCardDescription>
                    Minutos en tarea (verde) y libres (rojo) por miembro — los primeros del ranking necesitan
                    atención.
                  </AppleCardDescription>
                </div>
              </AppleCardHeader>
              {stackedData.length === 0 ? (
                <p className="py-6 text-center text-sm text-muted-foreground">
                  Sin entregas todavía — el gráfico aparece con el primer trabajo.
                </p>
              ) : (
                <MonoRoundedStackedBarChart
                  data={stackedData}
                  xKey="miembro"
                  series={[
                    { key: "trabajo", label: "Trabajo" },
                    { key: "baches", label: "Baches" },
                  ]}
                  colors={[PM_SEMANTIC.onTime, PM_SEMANTIC.late]}
                  height={Math.max(220, stackedData.length * 42)}
                  formatTooltipValue={(value) => formatDuration(Number(value) * 60)}
                />
              )}
            </AppleCard>
            <AppleCard className="flex flex-col">
              <AppleCardHeader>
                <div>
                  <AppleCardTitle>Distribución de baches</AppleCardTitle>
                  <AppleCardDescription>
                    Pausas cortas, descansos y descansos largos del día, en minutos.
                  </AppleCardDescription>
                </div>
              </AppleCardHeader>
              <div className="flex flex-1 items-center justify-center">
                {donutData.length === 0 ? (
                  <p className="py-6 text-center text-sm text-muted-foreground">Sin baches hoy — día compacto.</p>
                ) : (
                  <MonoRoundedDonutChart
                    data={donutData}
                    colors={donutColors}
                    height={240}
                    formatTooltipValue={(value) => formatDuration(Number(value) * 60)}
                  />
                )}
              </div>
            </AppleCard>
            <AppleCard className="lg:col-span-2">
              <AppleCardHeader>
                <div>
                  <AppleCardTitle>Minutos en tarea por miembro</AppleCardTitle>
                  <AppleCardDescription>
                    Tiempo total en tarea, de menor a mayor — los primeros necesitan atención.
                  </AppleCardDescription>
                </div>
              </AppleCardHeader>
              {workChart.length === 0 ? (
                <p className="py-6 text-center text-sm text-muted-foreground">
                  Sin entregas todavía — el tiempo en tarea aparece con el primer trabajo.
                </p>
              ) : (
                <MonoRoundedBarChart
                  data={workChart}
                  layout="horizontal"
                  pointColors={[PM_SEMANTIC.late]}
                  height={Math.max(180, workChart.length * 40)}
                  seriesName="Tiempo en tarea"
                  formatTooltipValue={(value) => formatDuration(Number(value))}
                />
              )}
            </AppleCard>
            <AppleCard className="lg:col-span-3">
              <AppleCardHeader>
                <div>
                  <AppleCardTitle>Tareas por miembro</AppleCardTitle>
                  <AppleCardDescription>Menos tareas primero — el foco destacado necesita atención.</AppleCardDescription>
                </div>
              </AppleCardHeader>
              <MonoRoundedBarChart
                data={tasksChart}
                layout="horizontal"
                pointColors={[PM_SEMANTIC.late]}
                height={Math.max(180, tasksChart.length * 40)}
                seriesName="Tareas"
              />
            </AppleCard>
          </div>
        </>
      )}

      {/* Bucket sin vincular: colapsable cerrado por defecto (<details>
          nativo, server-friendly). Cada fila trae su vínculo manual (select
          de la célula actual + Vincular); al vincular cuenta en el reporte y
          sale del bucket — en cero la card desaparece. */}
      {report.unlinked.length > 0 ? (
        <AppleCard>
          <details className="group">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2">
              <AppleCardTitle>
                Sin vincular: {report.unlinked.length}
              </AppleCardTitle>
              <ChevronDownIcon
                className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
                aria-hidden
              />
            </summary>
            <p className="mt-1 text-xs text-muted-foreground">
              {readOnly
                ? "Entregaron pero no están vinculados a nadie — pedile al supervisor que los vincule."
                : "Entregaron pero no están vinculados a nadie — vinculalos a tu célula o avisale a tu PM."}
            </p>
            <ul className="mt-2 divide-y divide-foreground/5">
              {report.unlinked.map((entry) => (
                <li key={entry.rpcUsername} className="space-y-2 py-3">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-foreground">
                        {entry.rpcFullName ?? entry.rpcUsername}
                      </p>
                      <p className="truncate font-mono text-xs text-muted-foreground">{entry.rpcUsername}</p>
                    </div>
                    <span className="shrink-0 text-sm tabular-nums text-muted-foreground">
                      {entry.stats.tareas} tarea{entry.stats.tareas === 1 ? "" : "s"}
                    </span>
                  </div>
                  {readOnly ? null : (
                    <LinkUnlinkedForm rpcUsername={entry.rpcUsername} targets={linkTargets} />
                  )}
                </li>
              ))}
            </ul>
          </details>
        </AppleCard>
      ) : null}

      <MemberDayDialog
        key={`${fecha}|${schema}|${celula ?? "propio"}|${drilldownKey ?? "none"}`}
        open={drilldownKey !== null}
        onOpenChange={(open) => {
          if (!open) setDrilldownKey(null)
        }}
        memberName={drilldownMember?.stats.displayName ?? ""}
        artDate={fecha}
        schemaId={schema}
        memberId={drilldownMember?.stats.memberId ?? ""}
      />
    </div>
  )
}

export type SeguimientoRangeReportProps = {
  range: SupervisorRangeReport
  /** true = la iniciativa seleccionada tuvo entregas en el rango (scoped, no global). */
  hasMovement: boolean
  /** Siempre concreto: el reporte/KPIs/timelines/dialog/refresh van scoped. */
  schema: string
  /** Célula seleccionada (null = roster propio, sin célula). */
  celula: string | null
  /** Célula del supervisor (null = sin célula / vista PM). */
  ownCelula: string | null
  /** Miembros de TODAS las células (deduplicados) para el vínculo manual. */
  linkTargets: Array<{ personId: string; displayName: string; celula: string | null }>
  /** PM read-only: oculta los formularios de vínculo manual (sin actions). */
  readOnly?: boolean
}

/**
 * Reporte de RANGO: resumen agregado (KPIs + tabla por miembro sobre todo
 * el rango) + UNA sección diaria por día con movimiento, reutilizando
 * SeguimientoReport (mismos KPIs, timelines, gráficos y bucket sin vincular
 * por día, con su drill-down). Sin timeline mergeada del rango.
 */
export function SeguimientoRangeReport({
  range,
  hasMovement,
  schema,
  celula,
  ownCelula,
  linkTargets,
  readOnly = false,
}: SeguimientoRangeReportProps) {
  if (!hasMovement || range.days.length === 0) {
    return (
      <AppleCard>
        <p className="py-6 text-center text-sm text-muted-foreground">
          Sin movimiento para esta iniciativa en este rango — todavía no hay entregas registradas.
        </p>
      </AppleCard>
    )
  }

  const isOwn = celula !== null && celula === ownCelula
  const celulaLabel = celula === null ? "Mi equipo" : isOwn ? "Mi célula" : celula

  const totalTareas = range.ranked.reduce((acc, r) => acc + r.stats.tareas, 0)
  const weightedAvg =
    totalTareas === 0
      ? null
      : range.ranked.reduce((acc, r) => acc + (r.stats.promedio ?? 0) * r.stats.tareas, 0) / totalTareas
  const totalBaches = range.ranked.reduce((acc, r) => acc + r.stats.baches, 0)

  const kpis = [
    { label: "Tareas en el rango", value: String(totalTareas), hint: celulaLabel.toLowerCase(), tone: "default" as const },
    { label: "Tiempo promedio", value: formatDuration(weightedAvg), hint: "por tarea", tone: "default" as const },
    { label: "Bache total", value: formatDuration(totalBaches), hint: "sin entregas", tone: "default" as const },
    {
      label: "Días con movimiento",
      value: String(range.days.length),
      hint: "en el rango",
      tone: "default" as const,
    },
  ]

  return (
    <div className="space-y-6">
      {/* Resumen agregado del rango: tareas/promedio/baches sumados por
          miembro en todo el rango (baches intradía, sin overnights). */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {kpis.map((kpi) => (
          <Card key={kpi.label} size="sm">
            <CardContent>
              <MonoRoundedKpiCardChart
                label={kpi.label}
                value={kpi.value}
                hint={kpi.hint}
                data={[]}
                tone={kpi.tone}
              />
            </CardContent>
          </Card>
        ))}
      </div>

      <AppleCard className="flex flex-col overflow-hidden">
        <AppleCardHeader>
          <div>
            <AppleCardTitle>Miembros en el rango</AppleCardTitle>
            <AppleCardDescription>
              Agregado de todo el rango — el detalle por día está abajo, con sus timelines.
            </AppleCardDescription>
          </div>
        </AppleCardHeader>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-muted-foreground">
                <th className="py-2 pr-3 font-medium">Miembro</th>
                <th className="py-2 pr-3 text-right font-medium">Tareas</th>
                <th className="py-2 pr-3 text-right font-medium">Prom.</th>
                <th className="hidden py-2 pr-3 text-right font-medium md:table-cell">Bache total</th>
                <th className="hidden py-2 pr-3 text-right font-medium sm:table-cell">Última entrega</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-foreground/5">
              {range.ranked.map((row) => {
                const flags = memberFlags(row.stats)
                const needsAttention = flags.length > 0
                return (
                  <tr key={row.key}>
                    <td className="py-2.5 pr-3 font-medium text-foreground">{row.stats.displayName}</td>
                    <td className="py-2.5 pr-3 text-right tabular-nums">{row.stats.tareas}</td>
                    <td
                      className={cn(
                        "py-2.5 pr-3 text-right tabular-nums",
                        needsAttention ? "font-semibold text-destructive" : "text-foreground",
                      )}
                    >
                      {formatDuration(row.stats.promedio)}
                    </td>
                    <td
                      className={cn(
                        "hidden py-2.5 pr-3 text-right tabular-nums md:table-cell",
                        needsAttention ? "font-semibold text-destructive" : "text-foreground",
                      )}
                    >
                      {formatDuration(row.stats.baches)}
                    </td>
                    <td className="hidden py-2.5 pr-3 text-right tabular-nums sm:table-cell">
                      {formatArgTime(row.stats.ultima)}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </AppleCard>

      {/* Un día por sección, reutilizando la vista diaria completa (KPIs,
          Día en línea, Focos, gráficos, bucket sin vincular con su vínculo
          y drill-down del día). */}
      {range.days.map((day) => (
        <section key={day.artDate} aria-label={formatLongDate(day.artDate)} className="space-y-4">
          <p className="text-sm font-semibold text-foreground first-letter:uppercase">
            {formatLongDate(day.artDate)}
          </p>
          <SeguimientoReport
            report={day}
            hasMovement
            fecha={day.artDate}
            schema={schema}
            celula={celula}
            ownCelula={ownCelula}
            linkTargets={linkTargets}
            readOnly={readOnly}
          />
        </section>
      ))}
    </div>
  )
}
