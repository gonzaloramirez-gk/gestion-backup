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
 *
 * Tramos (2026-09-25, pedido del dueño): cuando el header trae `manana`/
 * `tarde`, un toggle PEQUEÑO y sutil (texto puro, sin bordes ni fondos) junto
 * al título deja ver los MISMOS 4 números + usuarios de cada tramo
 * (Mañana 09:15–13:00 / Tarde 14:00–17:00 ART). Default = Día; los tramos
 * viajan YA calculados por el server (nada se agrega acá). Con las props
 * opcionales `period`/`onPeriodChange` el toggle es CONTROLADO (estado
 * arriba: los badges de desvío reaccionan al MISMO tramo); sin props queda
 * el estado local de siempre (callers existentes intactos).
 */

import { useState } from "react"

import { AppleCard } from "@/components/feature/card"
import { formatBacheMinutes } from "@/lib/domain/baches"
import { formatDuration } from "@/components/feature/seguimiento/format"
import {
  formatAvgTasksPerUser,
  initiativeHeaderTitle,
  type InitiativeDayHeader as InitiativeDayHeaderData,
  type InitiativePeriodKey,
} from "@/lib/domain/initiative-day-header"

/**
 * Vista activa del encabezado: el día o uno de los tramos (exportado para
 * que los callers puedan controlar el toggle desde arriba).
 */
export type HeaderPeriodView = "dia" | InitiativePeriodKey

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

/** Botón de texto del toggle de tramo: sutil, sin bordes ni fondos. */
function PeriodToggleButton({
  label,
  active,
  onClick,
}: {
  label: string
  active: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`text-xs transition-colors ${
        active ? "font-semibold text-foreground" : "text-muted-foreground hover:text-foreground"
      }`}
    >
      {label}
    </button>
  )
}

/**
 * Encabezado con toggle OPCIONALMENTE controlado: con `period`/
 * `onPeriodChange` el caller manda (los badges de desvío reaccionan al
 * MISMO tramo); sin props queda el estado local de siempre (los callers
 * existentes no cambian).
 */
export function InitiativeDayHeader({
  header,
  period,
  onPeriodChange,
}: {
  header: InitiativeDayHeaderData
  /** Tramo controlado por el caller (default: estado local "dia"). */
  period?: HeaderPeriodView
  /** Cambio del caller cuando el toggle se toca (modo controlado). */
  onPeriodChange?: (period: HeaderPeriodView) => void
}) {
  const [localPeriod, setLocalPeriod] = useState<HeaderPeriodView>("dia")
  const selected = period ?? localPeriod
  const setSelected = (next: HeaderPeriodView) => {
    if (onPeriodChange) onPeriodChange(next)
    else setLocalPeriod(next)
  }
  const hasManana = header.manana !== undefined
  const hasTarde = header.tarde !== undefined
  const showToggle = hasManana || hasTarde
  // Vista activa: el tramo elegido, o el día (fallback ante tramo ausente).
  const effectivePeriod: HeaderPeriodView =
    selected === "manana" && header.manana
      ? "manana"
      : selected === "tarde" && header.tarde
        ? "tarde"
        : "dia"
  const view: InitiativeDayHeaderData =
    effectivePeriod === "manana"
      ? (header.manana as InitiativeDayHeaderData)
      : effectivePeriod === "tarde"
        ? (header.tarde as InitiativeDayHeaderData)
        : header
  const title = initiativeHeaderTitle(effectivePeriod)
  const total = String(Math.max(0, view.totalTareas))
  const avgTasks = formatAvgTasksPerUser(view.avgTareasPorUsuario)
  const avgTaskTime = formatDuration(view.avgTareaSeconds)
  const avgBache = formatBacheMinutes(Math.max(0, view.avgBacheSeconds))
  return (
    <section aria-label={title}>
      <AppleCard>
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <p className="text-sm font-semibold text-foreground">
              {title}
              <span className="ml-2 font-normal text-muted-foreground">
                {view.usuarios === 1 ? "1 usuario" : `${view.usuarios} usuarios`}
              </span>
            </p>
            {showToggle ? (
              <div className="flex items-center gap-1.5" role="group" aria-label="Período del promedio">
                <PeriodToggleButton label="Día" active={selected === "dia"} onClick={() => setSelected("dia")} />
                {hasManana ? (
                  <>
                    <span aria-hidden className="text-xs text-muted-foreground/60">
                      |
                    </span>
                    <PeriodToggleButton
                      label="Mañana"
                      active={selected === "manana"}
                      onClick={() => setSelected("manana")}
                    />
                  </>
                ) : null}
                {hasTarde ? (
                  <>
                    <span aria-hidden className="text-xs text-muted-foreground/60">
                      |
                    </span>
                    <PeriodToggleButton
                      label="Tarde"
                      active={selected === "tarde"}
                      onClick={() => setSelected("tarde")}
                    />
                  </>
                ) : null}
              </div>
            ) : null}
          </div>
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
