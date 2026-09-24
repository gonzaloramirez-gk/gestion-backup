"use client"

/**
 * Encabezado de iniciativa en /seguimiento — los 4 números DEL DÍA EN VISTA
 * (decisión de usuario 2026-09, reemplaza las KPI cards y la sección
 * histórica en /seguimiento). MISMO componente para planilla y plataforma,
 * supervisor y PM (paridad por construcción).
 *
 * Presentacional puro sobre el header ya calculado por el server
 * (`computeInitiativeDayHeader`, 0 agregación histórica): Total tareas del
 * día, tareas promedio por usuario, tiempo promedio por tarea (floor de
 * trabajo, `formatDuration`) y total de baches promedio por usuario
 * (canónico, `formatBacheMinutes`). Título solo "Promedio del día" + conteo
 * "N usuarios" (decisión 2026-09-24: sin subtítulo — el alcance global ya
 * está decidido y documentado, no se explica en la UI).
 * Tokens + dark mode (bg-card/foreground, como
 * `BachesInitiativeMetrics`). Día vacío → ceros, sin romper.
 */

import { AppleCard } from "@/components/feature/card"
import { formatBacheMinutes } from "@/lib/domain/baches"
import { formatDuration } from "@/components/feature/seguimiento/format"
import {
  formatAvgTasksPerUser,
  type InitiativeDayHeader as InitiativeDayHeaderData,
} from "@/lib/domain/initiative-day-header"

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <span className="min-w-0 text-right" title={`${label}: ${value}`}>
      <span className="block text-[10px] uppercase tracking-wide text-muted-foreground">{label}</span>
      <span className="block truncate text-sm font-semibold tabular-nums text-foreground" title={value}>
        {value}
      </span>
    </span>
  )
}

export function InitiativeDayHeader({ header }: { header: InitiativeDayHeaderData }) {
  const total = String(Math.max(0, header.totalTareas))
  const avgTasks = formatAvgTasksPerUser(header.avgTareasPorUsuario)
  const avgTaskTime = formatDuration(header.avgTareaSeconds)
  const avgBache = formatBacheMinutes(Math.max(0, header.avgBacheSeconds))
  return (
    <section aria-label="Promedio del día">
      <AppleCard>
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <p className="text-sm font-semibold text-foreground">
            Promedio del día
            <span className="ml-2 font-normal text-muted-foreground">
              {header.usuarios === 1 ? "1 usuario" : `${header.usuarios} usuarios`}
            </span>
          </p>
          <div className="grid w-full min-w-0 grid-cols-2 gap-x-6 gap-y-2 min-[420px]:grid-cols-4 sm:w-auto">
            <Metric label="Total tareas" value={total} />
            <Metric label="Tareas por usuario" value={avgTasks} />
            <Metric label="Tiempo por tarea" value={avgTaskTime} />
            <Metric label="Total baches promedio por usuario" value={avgBache} />
          </div>
        </div>
      </AppleCard>
    </section>
  )
}
