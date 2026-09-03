"use client"

/**
 * Vista de /seguimiento — client SOLO visual: recibe el reporte ya agregado
 * del service (server-first) y renderiza filtros, KPIs, "Día en línea"
 * (timelines por miembro), tabla con drill-down, gráficos estilo PM
 * (mono-rounded-*) y bucket sin vincular.
 *
 * Filtros server-first (patrón pm-dashboard/view): el form GET y los tabs
 * cambian searchParams (?fecha=&schema=) y el server re-renderiza. El botón
 * "Actualizar" revalida la ruta (lee de nuevo la DB local; el sync real
 * contra la RPC viene después).
 *
 * Copy: "peor" nunca se dice — es orden + flags ("Focos de hoy",
 * "Necesitan atención").
 */
import Link from "next/link"
import { useRouter } from "next/navigation"
import { useState, useTransition } from "react"
import { AlertTriangleIcon, CalendarClockIcon, ChevronRightIcon, RefreshCwIcon } from "lucide-react"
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
import type { InitiativeRow } from "@/lib/db/schema"
import type { SupervisorDailyReport } from "@/lib/services/seguimiento"
import { formatArgTime, formatDuration, formatLongDate, memberFlags, truncateLabel } from "./format"
import { InitiativesCard } from "./initiatives-card"
import { MemberDayDialog } from "./member-dialog"
import { MemberTimeline } from "./member-timeline"

export type SeguimientoViewProps = {
  report: SupervisorDailyReport
  /** Iniciativas con entregas ese día (global) — tabs del header. */
  initiatives: InitiativeRow[]
  /** Iniciativas REGISTRADAS (catálogo) — card de test al final. */
  registered: InitiativeRow[]
  fecha: string
  /** null = todas las iniciativas agregadas. */
  schema: string | null
  /** Células para las pills (propia primero). */
  celulas: string[]
  /** Célula seleccionada (null = roster propio, sin célula). */
  celula: string | null
  /** Célula del supervisor (null = sin célula). */
  ownCelula: string | null
}

function hrefFor(fecha: string, schema: string | null, celula: string | null): string {
  const params = new URLSearchParams({ fecha })
  if (schema) params.set("schema", schema)
  if (celula) params.set("celula", celula)
  return `/seguimiento?${params.toString()}`
}

function shortName(name: string): string {
  return truncateLabel(name)
}

function RefreshButton({ schema }: { schema: string | null }) {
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

export function SeguimientoView({
  report,
  initiatives,
  registered,
  fecha,
  schema,
  celulas,
  celula,
  ownCelula,
}: SeguimientoViewProps) {
  const [drilldownKey, setDrilldownKey] = useState<string | null>(null)
  const drilldownMember = drilldownKey ? report.ranked.find((r) => r.key === drilldownKey) : undefined

  const activeName = schema ? initiatives.find((i) => i.schema_id === schema)?.name : undefined
  const scopeLabel = schema ? (activeName ?? "Iniciativa") : "Todas las iniciativas"
  const isOwn = celula !== null && celula === ownCelula
  const auditingOther = celula !== null && celula !== ownCelula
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
      {/* Header: fecha + tabs de iniciativa + actualizar */}
      <AppleCard>
        <form method="get" action="/seguimiento" className="flex flex-wrap items-end gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="fecha" className="text-xs text-muted-foreground">
              Día
            </Label>
            <Input type="date" id="fecha" name="fecha" defaultValue={fecha} className="w-40" />
          </div>
          <input type="hidden" name="schema" value={schema ?? "todas"} />
          {celula ? <input type="hidden" name="celula" value={celula} /> : null}
          <Button type="submit" size="sm">
            Ver día
          </Button>
          <Button variant="ghost" size="sm" nativeButton={false} render={<Link href="/seguimiento" />}>
            Hoy
          </Button>
          <span className="ml-auto">
            <RefreshButton schema={schema} />
          </span>
        </form>
        <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Iniciativa">
          <Link
            href={hrefFor(fecha, null, celula)}
            role="tab"
            aria-selected={schema === null}
            className={`rounded-full px-3 py-1 text-sm transition-colors ${
              schema === null
                ? "bg-foreground font-medium text-background"
                : "bg-foreground/5 text-muted-foreground hover:bg-foreground/10"
            }`}
          >
            Todas
          </Link>
          {initiatives.map((initiative) => (
            <Link
              key={initiative.schema_id}
              href={hrefFor(fecha, initiative.schema_id, celula)}
              role="tab"
              aria-selected={schema === initiative.schema_id}
              className={`rounded-full px-3 py-1 text-sm transition-colors ${
                schema === initiative.schema_id
                  ? "bg-foreground font-medium text-background"
                  : "bg-foreground/5 text-muted-foreground hover:bg-foreground/10"
              }`}
            >
              {initiative.name}
            </Link>
          ))}
        </div>
        {celulas.length > 0 ? (
          <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Célula">
            {celulas.map((c) => {
              const own = c === ownCelula
              const active = c === celula
              return (
                <Link
                  key={c}
                  href={hrefFor(fecha, schema, c)}
                  role="tab"
                  aria-selected={active}
                  className={`rounded-full px-3 py-1 text-sm transition-colors ${
                    active
                      ? "bg-foreground font-medium text-background"
                      : own
                        ? "bg-foreground/10 font-medium text-foreground hover:bg-foreground/15"
                        : "bg-foreground/5 text-muted-foreground hover:bg-foreground/10"
                  }`}
                >
                  {own ? `Mi célula (${c})` : c}
                </Link>
              )
            })}
          </div>
        ) : null}
        <p className="text-xs text-muted-foreground">
          Datos locales del {formatLongDate(fecha)} · {scopeLabel} · {celulaLabel} · el botón Actualizar sincroniza
          la iniciativa vista y refresca.
        </p>
      </AppleCard>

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

      {initiatives.length === 0 ? (
        <AppleCard>
          <p className="py-6 text-center text-sm text-muted-foreground">
            Sin movimiento este día — todavía no hay entregas registradas.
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
                    {celulaLabel}, ordenada por atención necesaria — tocá un nombre para ver sus tareas.
                  </p>
                </div>
                <Badge
                  variant={zerosCount > 0 ? "destructive" : "outline"}
                  className={cn("shrink-0 tabular-nums", zerosCount === 0 && "text-amber-600 dark:text-amber-400")}
                >
                  {report.ranked.length}
                </Badge>
              </div>
              <ScrollArea className="min-h-0 max-h-full flex-1">
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-muted-foreground">
                    <th className="w-8 py-2 pr-2 font-medium">#</th>
                    <th className="py-2 pr-3 font-medium">Miembro</th>
                    <th className="py-2 pr-3 text-right font-medium">Tareas</th>
                    <th className="py-2 pr-3 text-right font-medium">Prom.</th>
                    <th className="hidden py-2 pr-3 text-right font-medium md:table-cell">Bache total</th>
                    <th className="hidden py-2 pr-3 text-right font-medium lg:table-cell">Reintentos</th>
                    <th className="hidden py-2 pr-3 text-right font-medium sm:table-cell">Última entrega</th>
                    <th className="py-2 font-medium">Estado</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-foreground/5">
                  {report.ranked.map((row, rank) => {
                    const flags = memberFlags(row.stats)
                    const needsAttention = flags.length > 0
                    return (
                      <tr key={row.key}>
                        <td className="py-2.5 pr-2">
                          <span
                            className={cn(
                              "flex size-6 items-center justify-center rounded-full text-[10px] font-semibold tabular-nums",
                              rank === 0
                                ? "bg-destructive/10 text-destructive"
                                : "bg-muted text-foreground/60",
                            )}
                            aria-label={`Puesto ${rank + 1}`}
                          >
                            {rank + 1}
                          </span>
                        </td>
                        <td className="py-2.5 pr-3">
                          <button
                            type="button"
                            onClick={() => setDrilldownKey(row.key)}
                            className="cursor-pointer text-left font-medium text-foreground underline-offset-4 hover:underline"
                          >
                            {row.stats.displayName}
                          </button>
                          {auditingOther ? (
                            <span className="mt-0.5 block">
                              <Badge variant="outline" className="font-normal text-muted-foreground">
                                {celula}
                              </Badge>
                            </span>
                          ) : null}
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
                        <td className="hidden py-2.5 pr-3 text-right tabular-nums lg:table-cell">
                          {row.stats.reintentos}
                        </td>
                        <td className="hidden py-2.5 pr-3 text-right tabular-nums sm:table-cell">
                          {formatArgTime(row.stats.ultima)}
                        </td>
                        <td className="py-2.5">
                          <span className="flex flex-wrap gap-1">
                            {flags.length === 0 ? (
                              <span className="text-xs text-muted-foreground">Al día</span>
                            ) : (
                              flags.map((flag) => (
                                <Badge
                                  key={flag}
                                  variant={flag === "Sin entregas" ? "destructive" : "outline"}
                                >
                                  {flag}
                                </Badge>
                              ))
                            )}
                          </span>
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

      {/* Bucket sin vincular: visible, nunca silencioso */}
      {report.unlinked.length > 0 ? (
        <AppleCard>
          <AppleCardHeader>
            <div>
              <AppleCardTitle>
                Sin vincular: {report.unlinked.length} usuario{report.unlinked.length === 1 ? "" : "s"} con entregas
                sin match local
              </AppleCardTitle>
              <AppleCardDescription>
                Entregaron pero no están vinculados a nadie — avisale a tu PM para vincularlos.
              </AppleCardDescription>
            </div>
          </AppleCardHeader>
          <ul className="divide-y divide-foreground/5">
            {report.unlinked.map((entry) => (
              <li key={entry.rpcUsername} className="flex items-center justify-between gap-3 py-2">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-foreground">
                    {entry.rpcFullName ?? entry.rpcUsername}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">{entry.rpcUsername}</p>
                </div>
                <span className="shrink-0 text-sm tabular-nums text-muted-foreground">
                  {entry.stats.tareas} tarea{entry.stats.tareas === 1 ? "" : "s"}
                </span>
              </li>
            ))}
          </ul>
        </AppleCard>
      ) : null}

      {/* Registro local para el sync (test): al final, sin tocar KPIs/tabla */}
      <InitiativesCard registered={registered} />

      <MemberDayDialog
        key={`${fecha}|${schema ?? "todas"}|${celula ?? "propio"}|${drilldownKey ?? "none"}`}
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
