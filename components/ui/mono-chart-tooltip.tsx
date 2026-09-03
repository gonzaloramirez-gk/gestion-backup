"use client"

/**
 * Tooltip compartido de los mono-charts (adaptados de Amicro). Los componentes
 * mono-rounded-* originales dependían de DitherChartTooltipContent del sitio
 * demo; acá vive una versión única alineada a los tokens del proyecto
 * (misma estética que tenía el tooltip de chart-kit).
 */

type TooltipEntry = { name?: string | number; value?: string | number; color?: string }

/** Props que recharts inyecta en un Tooltip con `content`. */
export type MonoTooltipContentProps = {
  active?: boolean
  payload?: ReadonlyArray<TooltipEntry>
  label?: string | number
  /**
   * Formatea el valor visible (p. ej. duraciones humanizadas en español).
   * Default: el valor crudo como string.
   */
  formatValue?: (value: string | number, name: string | number | undefined) => string
}

export function MonoChartTooltipContent({ active, payload, label, formatValue }: MonoTooltipContentProps) {
  if (!active || !payload || payload.length === 0) return null
  return (
    <div className="rounded-xl border border-foreground/10 bg-background/95 px-3 py-2 text-xs shadow-lg backdrop-blur">
      {label !== undefined && label !== "" ? (
        <p className="mb-1 font-medium text-foreground">{String(label)}</p>
      ) : null}
      <div className="space-y-0.5">
        {payload.map((entry, i) => (
          <p key={i} className="flex items-center gap-1.5 text-muted-foreground">
            <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: entry.color }} aria-hidden />
            {String(entry.name ?? "")}
            {": "}
            <span className="font-medium tabular-nums text-foreground">
              {formatValue && entry.value !== undefined
                ? formatValue(entry.value, entry.name)
                : String(entry.value)}
            </span>
          </p>
        ))}
      </div>
    </div>
  )
}

/** Estilo común de ejes/grid de los mono-charts (limpio, sin líneas de eje). */
export const MONO_AXIS_TICK = { fontSize: 11, fill: "var(--muted-foreground)" }
export const MONO_GRID_STROKE = "var(--border)"
