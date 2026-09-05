"use client"

/**
 * Dashboard de analíticas. Server-first: el selector cambia `?task=` (y el
 * card plataforma `?schema=`) y el server re-renderiza — este componente
 * solo recibe los datos ya calculados y los grafica con recharts.
 *
 * Secciones: evolución diaria navegable por semana (1 gráfico combinado),
 * ritmo por hora (promedio o por fecha), cobertura de jornada (promedio +
 * datos crudos por día con selector de calendario) e iniciativas
 * plataforma (Supabase: serie diaria, desglose por iniciativa y miembros
 * matcheados por el pipeline de seguimiento).
 */
import { useMemo, useState } from "react"
import Link from "next/link"
import {
  CalendarIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ClockIcon,
  DatabaseIcon,
  HourglassIcon,
  TrendingUpIcon,
} from "lucide-react"
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { formatArgTime, formatDuration } from "@/components/feature/seguimiento/format"
import { Button } from "@/components/ui/button"
import { Calendar } from "@/components/ui/calendar"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Empty } from "@/components/ui/empty"
import type { InitiativeAnalytics, TaskAnalytics } from "@/lib/services/analytics"
import { cn } from "@/lib/utils"

/** Panel plataforma (Supabase): catálogo de iniciativas + series + filtro activo. */
type InitiativePanel = {
  catalog: Array<{ schemaId: string; name: string }>
  selectedSchemaId: string | null
  analytics: InitiativeAnalytics
}

type AnalyticsDashboardProps = {
  tasks: Array<{ id: string; title: string }>
  selectedTaskId: string
  analytics: TaskAnalytics
  /** Célula activa — se preserva en los links del panel plataforma. */
  celula?: string | null
  /** Panel plataforma; null/ausente = sin iniciativas registradas. */
  initiativePanel?: InitiativePanel | null
}

const CHART_STROKE = "var(--border, rgba(128,128,128,0.2))"

/**
 * Tooltip custom con clases del tema (bg-background/text-foreground) en vez
 * de estilos inline — así respeta dark mode y nunca queda negro sobre negro.
 */
function ChartTooltip({
  active,
  payload,
  label,
  format,
}: {
  active?: boolean
  payload?: ReadonlyArray<{ name?: string | number; value?: string | number; color?: string; dataKey?: string | number }>
  label?: string | number
  format?: (value: number, name: string, data?: unknown) => string
}) {
  if (!active || !payload || payload.length === 0) return null
  return (
    <div className="rounded-xl border border-foreground/10 bg-background/95 px-3 py-2 text-xs shadow-lg backdrop-blur">
      {label !== undefined ? <p className="mb-1 font-medium text-foreground">{label}</p> : null}
      <div className="space-y-0.5">
        {payload.map((entry, i) => (
          <p key={i} className="flex items-center gap-1.5 text-muted-foreground">
            <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: entry.color }} aria-hidden />
            {String(entry.name ?? entry.dataKey ?? "")}:{" "}
            <span className="font-medium tabular-nums text-foreground">
              {format ? format(Number(entry.value), String(entry.name ?? ""), undefined) : String(entry.value)}
            </span>
          </p>
        ))}
      </div>
    </div>
  )
}

function formatClock(seconds: number | null): string {
  if (seconds === null) return "—"
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`
}

/** "YYYY-MM-DD" → Date (mediodía local para evitar off-by-one de TZ). */
function parseDate(dateISO: string): Date {
  return new Date(`${dateISO}T12:00:00`)
}

function toISO(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
}

function addDays(date: Date, days: number): Date {
  const d = new Date(date)
  d.setDate(d.getDate() + days)
  return d
}

/** Lunes de la semana que contiene a `date`. */
function mondayOf(date: Date): Date {
  const d = new Date(date)
  const day = d.getDay() // 0 = domingo
  const diff = day === 0 ? -6 : 1 - day
  return addDays(d, diff)
}

const DAY_LABELS = ["Lun", "Mar", "Mié", "Jue", "Vie"]

export function AnalyticsDashboard({ tasks, selectedTaskId, analytics, celula = null, initiativePanel = null }: AnalyticsDashboardProps) {
  // ---- Evolución: navegación por semana (lunes como ancla) ----
  const availableDates = useMemo(() => analytics.daily.map((d) => d.date), [analytics.daily])
  const latestDate = availableDates[availableDates.length - 1]
  const [weekStart, setWeekStart] = useState<Date>(() => mondayOf(latestDate ? parseDate(latestDate) : new Date()))
  const [pickerOpen, setPickerOpen] = useState(false)

  const weekDays = useMemo(() => {
    const days: Array<{ date: string; label: string }> = []
    for (let i = 0; i < 5; i++) {
      const d = addDays(weekStart, i)
      days.push({ date: toISO(d), label: DAY_LABELS[i] })
    }
    return days
  }, [weekStart])

  const dailyByDate = useMemo(() => new Map(analytics.daily.map((d) => [d.date, d])), [analytics.daily])
  const weekData = weekDays.map((day) => {
    const point = dailyByDate.get(day.date)
    return {
      label: `${day.label} ${day.date.slice(8)}`,
      doneCount: point?.doneCount ?? 0,
      totalGapHours: point ? Math.round((point.totalGapSeconds / 3600) * 10) / 10 : 0,
      avgElapsedMinutes: point?.avgElapsedSeconds === null || point?.avgElapsedSeconds === undefined ? null : Math.round(point.avgElapsedSeconds / 60),
      hasData: point !== undefined,
    }
  })

  const weekLabel = `${weekDays[0].date.slice(8)} → ${weekDays[4].date.slice(8)} ${weekDays[0].date.slice(0, 4)}`

  // ---- Ritmo por hora: promedio o por fecha ----
  const rhythmDates = useMemo(() => Object.keys(analytics.hourlyByDate).sort(), [analytics.hourlyByDate])
  const [rhythmMode, setRhythmMode] = useState<"average" | "date">("average")
  const [rhythmDate, setRhythmDate] = useState<string | null>(rhythmDates[rhythmDates.length - 1] ?? null)

  const hourlyData = useMemo(() => {
    if (rhythmMode === "date" && rhythmDate && analytics.hourlyByDate[rhythmDate]) {
      return analytics.hourlyByDate[rhythmDate].map((h) => ({ ...h, label: `${String(h.hour).padStart(2, "0")}:00`, isLunch: h.hour >= 13 && h.hour < 14 }))
    }
    // Promedio: suma de inicios por hora sobre todas las fechas.
    const sums = new Map<number, { total: number; count: number }>()
    for (const series of Object.values(analytics.hourlyByDate)) {
      for (const h of series) {
        const acc = sums.get(h.hour) ?? { total: 0, count: 0 }
        acc.total += h.starts
        acc.count += 1
        sums.set(h.hour, acc)
      }
    }
    const result: Array<{ hour: number; label: string; starts: number; isLunch: boolean }> = []
    for (const [hour, acc] of [...sums.entries()].sort((a, b) => a[0] - b[0])) {
      result.push({
        hour,
        label: `${String(hour).padStart(2, "0")}:00`,
        starts: Math.round(acc.total / acc.count),
        isLunch: hour >= 13 && hour < 14,
      })
    }
    return result
  }, [rhythmMode, rhythmDate, analytics.hourlyByDate])

  // ---- Cobertura diaria: selector de fecha ----
  const [selectedDate, setSelectedDate] = useState<string | null>(availableDates[0] ?? null)
  const dailyRows = useMemo(
    () => (selectedDate ? analytics.dailyCoverage.filter((d) => d.date === selectedDate) : []),
    [analytics.dailyCoverage, selectedDate],
  )
  const selectedDay = selectedDate ? parseDate(selectedDate) : undefined

  const hasAnyData = availableDates.length > 0

  // ---- Iniciativas (plataforma): serie diaria + filtro por ?schema= ----
  /** Respeta prefers-reduced-motion: las barras del panel nuevo no animan. */
  const reducedMotion = useMemo(
    () => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    [],
  )

  const initiativeDailyData = useMemo(
    () =>
      (initiativePanel?.analytics.daily ?? []).map((point) => ({
        label: point.date.slice(5), // MM-DD
        doneCount: point.doneCount,
      })),
    [initiativePanel],
  )

  /** Promedio ponderado por entregas del rango (formateado como seguimiento). */
  const initiativeAvgLabel = useMemo(() => {
    const points = initiativePanel?.analytics.daily ?? []
    const total = points.reduce((sum, point) => sum + point.doneCount, 0)
    if (total === 0) return "—"
    const weighted = points.reduce(
      (sum, point) => sum + (point.avgElapsedSeconds ?? 0) * point.doneCount,
      0,
    )
    return formatDuration(weighted / total)
  }, [initiativePanel])

  /** Pills server-first: preserva tarea y célula, cambia solo ?schema=. */
  function schemaHref(schemaId: string | null): string {
    const params = new URLSearchParams({ task: selectedTaskId })
    if (celula) params.set("celula", celula)
    if (schemaId) params.set("schema", schemaId)
    return `/analytics?${params.toString()}`
  }

  return (
    <div className="space-y-6">
      {/* Selector de tarea */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-muted-foreground">Tarea:</span>
        <div className="flex flex-wrap gap-1.5">
          {tasks.map((task) => {
            const active = task.id === selectedTaskId
            return (
              <Link
                key={task.id}
                href={`/analytics?task=${task.id}`}
                className={
                  active
                    ? "rounded-full bg-foreground px-3 py-1.5 text-sm font-medium text-background shadow-sm"
                    : "rounded-full bg-foreground/5 px-3 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
                }
              >
                {task.title}
              </Link>
            )
          })}
        </div>
      </div>

      {/* 1. Evolución diaria — un solo gráfico, navegación por semana */}
      <AppleCard>
        <AppleCardHeader>
          <div className="flex items-center gap-2">
            <TrendingUpIcon className="size-4 text-muted-foreground" aria-hidden />
            <AppleCardTitle>Evolución</AppleCardTitle>
          </div>
          <AppleCardDescription>
            Tareas hechas, tiempo promedio y baches — lunes a viernes de la semana elegida.
          </AppleCardDescription>
        </AppleCardHeader>

        <div className="flex flex-wrap items-center gap-2 px-2 pb-3 sm:px-3">
          <div className="flex items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8 rounded-full"
              aria-label="Semana anterior"
              onClick={() => setWeekStart(addDays(weekStart, -7))}
            >
              <ChevronLeftIcon className="size-4" aria-hidden />
            </Button>
            <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
              <PopoverTrigger
                render={
                  <Button type="button" variant="outline" size="sm" className="justify-start gap-2">
                    <CalendarIcon className="size-3.5" aria-hidden />
                    {weekLabel}
                  </Button>
                }
              />
              <PopoverContent className="w-auto p-0" align="start">
                <Calendar
                  mode="single"
                  selected={weekStart}
                  onSelect={(day) => {
                    if (day) setWeekStart(mondayOf(day))
                    setPickerOpen(false)
                  }}
                />
              </PopoverContent>
            </Popover>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8 rounded-full"
              aria-label="Semana siguiente"
              onClick={() => setWeekStart(addDays(weekStart, 7))}
            >
              <ChevronRightIcon className="size-4" aria-hidden />
            </Button>
          </div>
        </div>

        {!hasAnyData ? (
          <Empty>Sin datos todavía — el próximo sync los genera.</Empty>
        ) : weekData.every((d) => !d.hasData) ? (
          <Empty>Sin datos en esta semana — navegá a otra con ‹ › o el calendario.</Empty>
        ) : (
          <>
            {/* Resumen de la semana */}
            <div className="grid grid-cols-3 gap-2 px-2 pb-4 sm:px-3">
              <div className="rounded-xl bg-foreground/5 px-3 py-2">
                <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Hechas</p>
                <p className="text-lg font-bold tabular-nums text-foreground">
                  {weekData.reduce((sum, d) => sum + d.doneCount, 0).toLocaleString("es-AR")}
                </p>
              </div>
              <div className="rounded-xl bg-foreground/5 px-3 py-2">
                <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Tiempo promedio</p>
                <p className="text-lg font-bold tabular-nums text-foreground">
                  {(() => {
                    const avgs = weekData.filter((d) => d.hasData && d.avgElapsedMinutes !== null)
                    if (avgs.length === 0) return "—"
                    return `${Math.round(avgs.reduce((sum, d) => sum + (d.avgElapsedMinutes ?? 0), 0) / avgs.length)} min`
                  })()}
                </p>
              </div>
              <div className="rounded-xl bg-foreground/5 px-3 py-2">
                <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Baches</p>
                <p className="text-lg font-bold tabular-nums text-foreground">
                  {(() => {
                    const total = weekData.reduce((sum, d) => sum + d.totalGapHours, 0)
                    return `${Math.round(total * 10) / 10} h`
                  })()}
                </p>
              </div>
            </div>

            <div className="h-64">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={weekData} margin={{ top: 8, right: 12, left: -12, bottom: 0 }} barCategoryGap="28%">
                  <CartesianGrid strokeDasharray="3 3" stroke={CHART_STROKE} vertical={false} />
                  <XAxis dataKey="label" tick={{ fontSize: 11 }} axisLine={false} tickLine={false} />
                  <YAxis yAxisId="count" allowDecimals={false} tick={{ fontSize: 11 }} axisLine={false} tickLine={false} width={36} />
                  <YAxis yAxisId="time" orientation="right" tick={false} axisLine={false} tickLine={false} width={0} />
                  <Tooltip
                    cursor={{ fill: "var(--foreground, rgba(128,128,128,0.06))" }}
                    content={
                      <ChartTooltip
                        format={(value, name) =>
                          name === "Hechas" ? `${value} tareas` : name === "Baches (h)" ? `${value} h` : name === "Tiempo promedio (min)" ? `${value} min` : `${value}`
                        }
                      />
                    }
                  />
                  <Bar yAxisId="count" dataKey="doneCount" name="Hechas" fill="var(--chart-1, #6366f1)" radius={[4, 4, 0, 0]} maxBarSize={36} />
                  <Line
                    yAxisId="time"
                    type="monotone"
                    dataKey="avgElapsedMinutes"
                    name="Tiempo promedio (min)"
                    stroke="var(--chart-3, #22c55e)"
                    strokeWidth={2.5}
                    dot={{ r: 3.5, strokeWidth: 0, fill: "var(--chart-3, #22c55e)" }}
                    connectNulls={false}
                  />
                  <Line
                    yAxisId="time"
                    type="monotone"
                    dataKey="totalGapHours"
                    name="Baches (h)"
                    stroke="var(--chart-2, #f97316)"
                    strokeWidth={2.5}
                    dot={{ r: 3.5, strokeWidth: 0, fill: "var(--chart-2, #f97316)" }}
                    connectNulls={false}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>

            {/* Leyenda */}
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-2 pt-3 sm:px-3">
              <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                <span className="h-2.5 w-2.5 rounded-[3px] bg-[var(--chart-1,#6366f1)]" aria-hidden /> Hechas
              </span>
              <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                <span className="h-0.5 w-4 rounded-full bg-[var(--chart-3,#22c55e)]" aria-hidden /> Tiempo promedio
              </span>
              <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                <span className="h-0.5 w-4 rounded-full bg-[var(--chart-2,#f97316)]" aria-hidden /> Baches
              </span>
              <span className="ml-auto inline-flex items-center gap-1 text-xs text-muted-foreground">
                Hechas: eje izquierdo · tiempo/baches: eje derecho
              </span>
            </div>
          </>
        )}
      </AppleCard>

      {/* 2. Ritmo por hora — promedio o por fecha */}
      <AppleCard>
        <AppleCardHeader>
          <div className="flex items-center gap-2">
            <ClockIcon className="size-4 text-muted-foreground" aria-hidden />
            <AppleCardTitle>Ritmo por hora</AppleCardTitle>
          </div>
          <AppleCardDescription>
            Inicios por hora en horario laboral (9:00–17:00). La barra amarilla es el almuerzo (13–14).
          </AppleCardDescription>
        </AppleCardHeader>

        <div className="flex flex-wrap items-center gap-2 px-2 pb-3 sm:px-3">
          <div className="flex gap-1 rounded-full bg-muted/40 p-1">
            <button
              type="button"
              onClick={() => setRhythmMode("average")}
              className={cn(
                "rounded-full px-3 py-1 text-xs font-medium transition-colors",
                rhythmMode === "average" ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
              )}
            >
              Promedio
            </button>
            <button
              type="button"
              onClick={() => setRhythmMode("date")}
              className={cn(
                "rounded-full px-3 py-1 text-xs font-medium transition-colors",
                rhythmMode === "date" ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
              )}
            >
              Por fecha
            </button>
          </div>

          {rhythmMode === "date" ? (
            <Popover>
              <PopoverTrigger
                render={
                  <Button type="button" variant="outline" size="sm" className="justify-start gap-2">
                    <CalendarIcon className="size-3.5" aria-hidden />
                    {rhythmDate ?? "Elegí un día"}
                  </Button>
                }
              />
              <PopoverContent className="w-auto p-0" align="start">
                <Calendar
                  mode="single"
                  selected={rhythmDate ? parseDate(rhythmDate) : undefined}
                  onSelect={(day) => day && setRhythmDate(toISO(day))}
                />
              </PopoverContent>
            </Popover>
          ) : null}
        </div>

        {hourlyData.length === 0 ? (
          <Empty>Sin datos de ritmo todavía.</Empty>
        ) : (
          <div className="h-56">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={hourlyData} margin={{ top: 8, right: 12, left: -12, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke={CHART_STROKE} />
                <XAxis dataKey="label" tick={{ fontSize: 10 }} />
                <YAxis allowDecimals={false} tick={{ fontSize: 12 }} />
                <Tooltip content={<ChartTooltip format={(value) => `${value} tareas iniciadas`} />} />
                <Bar dataKey="starts" name="Inicios" radius={[4, 4, 0, 0]}>
                  {hourlyData.map((h) => (
                    <Cell key={h.hour} fill={h.isLunch ? "var(--chart-5, #eab308)" : "var(--chart-4, #8b5cf6)"} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
      </AppleCard>

      {/* 3a. Cobertura de jornada — promedio */}
      <AppleCard>
        <AppleCardHeader>
          <div className="flex items-center gap-2">
            <HourglassIcon className="size-4 text-muted-foreground" aria-hidden />
            <AppleCardTitle>Cobertura de jornada</AppleCardTitle>
          </div>
          <AppleCardDescription>
            Hora promedio de inicio y fin de tareas por miembro, sobre los días con datos.
          </AppleCardDescription>
        </AppleCardHeader>
        {analytics.coverage.length === 0 ? (
          <Empty>Sin cobertura — los timestamps de la planilla generan este dato en cada sync.</Empty>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-foreground/10 text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <th className="px-3 py-2 font-medium">Miembro</th>
                  <th className="px-3 py-2 font-medium">Inicio promedio</th>
                  <th className="px-3 py-2 font-medium">Fin promedio</th>
                  <th className="px-3 py-2 font-medium">Días con datos</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-foreground/5">
                {analytics.coverage.map((c) => (
                  <tr key={c.memberId}>
                    <td className="px-3 py-2 font-medium text-foreground">{c.memberName}</td>
                    <td className="px-3 py-2 tabular-nums text-muted-foreground">{formatClock(c.avgStartSeconds)}</td>
                    <td className="px-3 py-2 tabular-nums text-muted-foreground">{formatClock(c.avgEndSeconds)}</td>
                    <td className="px-3 py-2 tabular-nums text-muted-foreground">{c.daysWithCoverage}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </AppleCard>

      {/* 3b. Cobertura de jornada — datos crudos por día con selector */}
      <AppleCard>
        <AppleCardHeader>
          <div className="flex items-center gap-2">
            <HourglassIcon className="size-4 text-muted-foreground" aria-hidden />
            <AppleCardTitle>Detalle de jornada por día</AppleCardTitle>
          </div>
          <AppleCardDescription>
            Datos crudos: a qué hora arrancó y finalizó cada miembro en el día seleccionado.
          </AppleCardDescription>
        </AppleCardHeader>

        {analytics.dailyCoverage.length === 0 ? (
          <Empty>Sin datos diarios todavía — el próximo sync los genera.</Empty>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2 px-2 pb-2 sm:px-3">
              <Popover>
                <PopoverTrigger
                  render={
                    <Button type="button" variant="outline" size="sm" className="justify-start gap-2">
                      <CalendarIcon className="size-3.5" aria-hidden />
                      {selectedDate ?? "Elegí un día"}
                    </Button>
                  }
                />
                <PopoverContent className="w-auto p-0" align="start">
                  <Calendar
                    mode="single"
                    selected={selectedDay}
                    onSelect={(day) => setSelectedDate(day ? toISO(day) : null)}
                    defaultMonth={selectedDay}
                  />
                </PopoverContent>
              </Popover>

              <div className="flex gap-1">
                {availableDates.slice(0, 5).map((date) => (
                  <button
                    key={date}
                    type="button"
                    onClick={() => setSelectedDate(date)}
                    className={cn(
                      "rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
                      date === selectedDate
                        ? "bg-foreground text-background"
                        : "bg-foreground/5 text-muted-foreground hover:bg-foreground/10",
                    )}
                  >
                    {date.slice(5)}
                  </button>
                ))}
              </div>
            </div>

            {dailyRows.length === 0 ? (
              <Empty>No hay datos de jornada para el día seleccionado.</Empty>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="border-b border-foreground/10 text-left text-xs uppercase tracking-wide text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2 font-medium">Miembro</th>
                      <th className="px-3 py-2 font-medium">Inicio</th>
                      <th className="px-3 py-2 font-medium">Fin</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-foreground/5">
                    {dailyRows.map((d, i) => (
                      <tr key={`${d.memberId}-${d.date}-${i}`}>
                        <td className="px-3 py-2 font-medium text-foreground">{d.memberName}</td>
                        <td className="px-3 py-2 tabular-nums text-muted-foreground">{formatClock(d.startSeconds)}</td>
                        <td className="px-3 py-2 tabular-nums text-muted-foreground">{formatClock(d.endSeconds)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </AppleCard>

      {/* 4. Iniciativas (plataforma — Supabase): serie diaria + desglose */}
      {initiativePanel ? (
        <AppleCard>
          <AppleCardHeader>
            <div className="flex items-center gap-2">
              <DatabaseIcon className="size-4 text-muted-foreground" aria-hidden />
              <AppleCardTitle>Iniciativas (plataforma)</AppleCardTitle>
            </div>
            <AppleCardDescription>
              Entregas de las iniciativas Supabase ({initiativePanel.analytics.desde.slice(5)} →{" "}
              {initiativePanel.analytics.hasta.slice(5)}) — deduplicadas como en seguimiento: gana el mayor intento, los extra cuentan como reintentos.
            </AppleCardDescription>
          </AppleCardHeader>

          {/* Filtro por iniciativa (server-first: ?schema=, preserva tarea y célula) */}
          <div className="flex flex-wrap items-center gap-1.5 px-2 pb-3 sm:px-3">
            <Link
              href={schemaHref(null)}
              className={
                initiativePanel.selectedSchemaId === null
                  ? "rounded-full bg-foreground px-3 py-1.5 text-sm font-medium text-background shadow-sm"
                  : "rounded-full bg-foreground/5 px-3 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
              }
            >
              Todas
            </Link>
            {initiativePanel.catalog.map((initiative) => (
              <Link
                key={initiative.schemaId}
                href={schemaHref(initiative.schemaId)}
                className={
                  initiative.schemaId === initiativePanel.selectedSchemaId
                    ? "rounded-full bg-foreground px-3 py-1.5 text-sm font-medium text-background shadow-sm"
                    : "rounded-full bg-foreground/5 px-3 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
                }
              >
                {initiative.name}
              </Link>
            ))}
          </div>

          {initiativePanel.analytics.daily.length === 0 ? (
            <Empty>Sin entregas de plataforma en el rango.</Empty>
          ) : (
            <>
              {/* Resumen del rango */}
              <div className="grid grid-cols-3 gap-2 px-2 pb-4 sm:px-3">
                <div className="rounded-xl bg-foreground/5 px-3 py-2">
                  <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Entregas</p>
                  <p className="text-lg font-bold tabular-nums text-foreground">
                    {initiativePanel.analytics.totalDeliveries.toLocaleString("es-AR")}
                  </p>
                </div>
                <div className="rounded-xl bg-foreground/5 px-3 py-2">
                  <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Tiempo promedio</p>
                  <p className="text-lg font-bold tabular-nums text-foreground">{initiativeAvgLabel}</p>
                </div>
                <div className="rounded-xl bg-foreground/5 px-3 py-2">
                  <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Reintentos</p>
                  <p className="text-lg font-bold tabular-nums text-foreground">
                    {initiativePanel.analytics.daily.reduce((sum, point) => sum + point.retryCount, 0).toLocaleString("es-AR")}
                  </p>
                </div>
              </div>

              {/* Serie diaria (misma estructura de gráfico que ritmo por hora) */}
              <div className="h-56">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={initiativeDailyData} margin={{ top: 8, right: 12, left: -12, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke={CHART_STROKE} vertical={false} />
                    <XAxis dataKey="label" tick={{ fontSize: 10 }} axisLine={false} tickLine={false} />
                    <YAxis allowDecimals={false} tick={{ fontSize: 11 }} axisLine={false} tickLine={false} width={36} />
                    <Tooltip
                      cursor={{ fill: "var(--foreground, rgba(128,128,128,0.06))" }}
                      content={<ChartTooltip format={(value) => `${value} entregas`} />}
                    />
                    <Bar
                      dataKey="doneCount"
                      name="Entregas"
                      fill="var(--chart-1, #6366f1)"
                      radius={[4, 4, 0, 0]}
                      maxBarSize={24}
                      isAnimationActive={!reducedMotion}
                      animationDuration={800}
                    />
                  </BarChart>
                </ResponsiveContainer>
              </div>

              {/* Desglose por iniciativa (solo en "Todas": filtrado = una fila) */}
              {initiativePanel.analytics.byInitiative.length > 1 ? (
                <div className="overflow-x-auto px-2 sm:px-3">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-foreground/10 text-left text-xs uppercase tracking-wide text-muted-foreground">
                        <th className="px-3 py-2 font-medium">Iniciativa</th>
                        <th className="px-3 py-2 font-medium">Entregas</th>
                        <th className="px-3 py-2 font-medium">Promedio</th>
                        <th className="px-3 py-2 font-medium">Reintentos</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-foreground/5">
                      {initiativePanel.analytics.byInitiative.map((row) => (
                        <tr key={row.schemaId}>
                          <td className="px-3 py-2 font-medium text-foreground">{row.initiativeName}</td>
                          <td className="px-3 py-2 tabular-nums text-muted-foreground">{row.doneCount}</td>
                          <td className="px-3 py-2 tabular-nums text-muted-foreground">{formatDuration(row.avgElapsedSeconds)}</td>
                          <td className="px-3 py-2 tabular-nums text-muted-foreground">{row.retryCount}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}

              {/* Miembros (matching del pipeline de seguimiento; lo no matcheado visible) */}
              {initiativePanel.analytics.members.length > 0 ? (
                <div className="overflow-x-auto px-2 sm:px-3">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-foreground/10 text-left text-xs uppercase tracking-wide text-muted-foreground">
                        <th className="px-3 py-2 font-medium">Miembro</th>
                        <th className="px-3 py-2 font-medium">Tareas</th>
                        <th className="px-3 py-2 font-medium">Promedio</th>
                        <th className="px-3 py-2 font-medium">Reintentos</th>
                        <th className="px-3 py-2 font-medium">Días</th>
                        <th className="px-3 py-2 font-medium">Última</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-foreground/5">
                      {initiativePanel.analytics.members.map((member) => (
                        <tr key={member.rpcUsername}>
                          <td className="px-3 py-2 font-medium text-foreground">
                            {member.displayName}
                            {member.matchVia === null ? (
                              <span className="ml-1.5 text-xs font-normal text-muted-foreground">sin vincular</span>
                            ) : null}
                          </td>
                          <td className="px-3 py-2 tabular-nums text-muted-foreground">{member.tasks}</td>
                          <td className="px-3 py-2 tabular-nums text-muted-foreground">{formatDuration(member.avgElapsedSeconds)}</td>
                          <td className="px-3 py-2 tabular-nums text-muted-foreground">{member.retries}</td>
                          <td className="px-3 py-2 tabular-nums text-muted-foreground">{member.daysActive}</td>
                          <td className="px-3 py-2 tabular-nums text-muted-foreground">{formatArgTime(member.lastActivity)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}
            </>
          )}
        </AppleCard>
      ) : null}
    </div>
  )
}
