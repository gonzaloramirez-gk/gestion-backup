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
 * trabajo, `formatDuration`) y bache promedio por usuario (canónico,
 * `formatBacheMinutes`). Alcance SIEMPRE global: todos los usuarios de todas
 * las células que trabajaron ese día en la iniciativa (el server lo garantiza:
 * plataforma pliega sin filtro de célula, planilla con fetch global acotado).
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
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-semibold text-foreground">
            Promedio del día — todos los usuarios que trabajaron ese día en esta iniciativa
            <span className="ml-2 font-normal text-muted-foreground">
              {header.usuarios === 1 ? "1 usuario" : `${header.usuarios} usuarios`}
            </span>
          </p>
          <div className="grid w-full min-w-0 grid-cols-2 gap-x-4 gap-y-1 sm:w-auto sm:grid-cols-4">
            <Metric label="Total tareas" value={total} />
            <Metric label="Tareas por usuario" value={avgTasks} />
            <Metric label="Tiempo por tarea" value={avgTaskTime} />
            <Metric label="Bache por usuario" value={avgBache} />
          </div>
        </div>
      </AppleCard>
    </section>
  )
}
