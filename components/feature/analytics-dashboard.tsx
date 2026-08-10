"use client"

/**
 * Dashboard de analíticas por tarea. Server-first: el selector cambia
 * `?task=` y el server re-renderiza — este componente solo recibe los datos
 * de la tarea ya seleccionada y los grafica con recharts.
 */
import Link from "next/link"
import { ClockIcon, FlameIcon, HourglassIcon, TrendingUpIcon } from "lucide-react"
import {
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { Empty } from "@/components/ui/empty"
import type { TaskAnalytics } from "@/lib/services/analytics"

type AnalyticsDashboardProps = {
  tasks: Array<{ id: string; title: string }>
  selectedTaskId: string
  analytics: TaskAnalytics
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  return `${hours}h ${minutes % 60}m`
}

function formatClock(seconds: number | null): string {
  if (seconds === null) return "—"
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`
}

export function AnalyticsDashboard({ tasks, selectedTaskId, analytics }: AnalyticsDashboardProps) {
  const weeklyData = analytics.weekly.map((w) => ({
    ...w,
    totalGapHours: Math.round((w.totalGapSeconds / 3600) * 10) / 10,
    avgElapsedMinutes: w.avgElapsedSeconds === null ? null : Math.round(w.avgElapsedSeconds / 60),
  }))

  const hourlyData = analytics.hourly.map((h) => ({
    ...h,
    label: `${String(h.hour).padStart(2, "0")}:00`,
  }))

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

      {/* 1. Evolución semanal */}
      <AppleCard>
        <AppleCardHeader>
          <div className="flex items-center gap-2">
            <TrendingUpIcon className="size-4 text-muted-foreground" aria-hidden />
            <AppleCardTitle>Evolución semanal</AppleCardTitle>
          </div>
          <AppleCardDescription>
            Tareas hechas, tiempo promedio por tarea y baches por semana.
          </AppleCardDescription>
        </AppleCardHeader>
        {weeklyData.length === 0 ? (
          <Empty>Sin datos semanales todavía — el próximo sync los genera.</Empty>
        ) : (
          <div className="space-y-6">
            <div className="h-56">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={weeklyData} margin={{ top: 8, right: 12, left: -12, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border, rgba(128,128,128,0.2))" />
                  <XAxis dataKey="week" tick={{ fontSize: 12 }} />
                  <YAxis allowDecimals={false} tick={{ fontSize: 12 }} />
                  <Tooltip
                    formatter={(value, name) =>
                      name === "doneCount" ? [`${value} tareas`, "Hechas"] : [String(value), String(name)]
                    }
                  />
                  <Line type="monotone" dataKey="doneCount" name="doneCount" stroke="var(--chart-1, #6366f1)" strokeWidth={2} dot={false} />
                </LineChart>
              </ResponsiveContainer>
            </div>
            <div className="h-56">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={weeklyData} margin={{ top: 8, right: 12, left: -12, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border, rgba(128,128,128,0.2))" />
                  <XAxis dataKey="week" tick={{ fontSize: 12 }} />
                  <YAxis tick={{ fontSize: 12 }} />
                  <Tooltip
                    formatter={(value, name) =>
                      name === "totalGapHours"
                        ? [`${value} h`, "Baches"]
                        : name === "avgElapsedMinutes"
                          ? [`${value} min`, "Tiempo promedio"]
                          : [String(value), String(name)]
                    }
                  />
                  <Bar dataKey="totalGapHours" name="totalGapHours" fill="var(--chart-2, #f97316)" radius={[4, 4, 0, 0]} />
                  <Line type="monotone" dataKey="avgElapsedMinutes" name="avgElapsedMinutes" stroke="var(--chart-3, #22c55e)" strokeWidth={2} dot={false} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>
        )}
      </AppleCard>

      {/* 2. Ritmo por hora */}
      <AppleCard>
        <AppleCardHeader>
          <div className="flex items-center gap-2">
            <ClockIcon className="size-4 text-muted-foreground" aria-hidden />
            <AppleCardTitle>Ritmo por hora</AppleCardTitle>
          </div>
          <AppleCardDescription>
            Cuántas tareas arrancan en cada hora del día — el pico es el momento de mayor actividad.
          </AppleCardDescription>
        </AppleCardHeader>
        <div className="h-56">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={hourlyData} margin={{ top: 8, right: 12, left: -12, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--border, rgba(128,128,128,0.2))" />
              <XAxis dataKey="label" tick={{ fontSize: 10 }} interval={2} />
              <YAxis allowDecimals={false} tick={{ fontSize: 12 }} />
              <Tooltip formatter={(value) => [`${value} tareas`, "Inicios"]} />
              <Bar dataKey="starts" fill="var(--chart-4, #8b5cf6)" radius={[4, 4, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </AppleCard>

      {/* 3. Cobertura de jornada */}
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

      {/* 4. Tareas colgadas */}
      <AppleCard>
        <AppleCardHeader>
          <div className="flex items-center gap-2">
            <FlameIcon className="size-4 text-muted-foreground" aria-hidden />
            <AppleCardTitle>Tareas colgadas</AppleCardTitle>
          </div>
          <AppleCardDescription>
            Filas con tiempo ≥ 2× el promedio del miembro (y al menos 5 min) — probablemente la tarea quedó abierta.
          </AppleCardDescription>
        </AppleCardHeader>
        {analytics.outliers.length === 0 ? (
          <Empty>Sin tareas colgadas detectadas en esta tarea.</Empty>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-foreground/10 text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <th className="px-3 py-2 font-medium">Miembro</th>
                  <th className="px-3 py-2 font-medium">Fecha</th>
                  <th className="px-3 py-2 font-medium">Inicio</th>
                  <th className="px-3 py-2 font-medium">Duración</th>
                  <th className="px-3 py-2 font-medium">Promedio del miembro</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-foreground/5">
                {analytics.outliers.map((o, i) => (
                  <tr key={`${o.memberId}-${o.date}-${i}`}>
                    <td className="px-3 py-2 font-medium text-foreground">{o.memberName}</td>
                    <td className="px-3 py-2 tabular-nums text-muted-foreground">{o.date}</td>
                    <td className="px-3 py-2 tabular-nums text-muted-foreground">
                      {o.timestampStart ? o.timestampStart.slice(11, 16) : "—"}
                    </td>
                    <td className="px-3 py-2 tabular-nums font-medium text-amber-600 dark:text-amber-400">
                      {formatDuration(o.elapsedSeconds)}
                    </td>
                    <td className="px-3 py-2 tabular-nums text-muted-foreground">
                      {formatDuration(o.memberAvgSeconds)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </AppleCard>
    </div>
  )
}
