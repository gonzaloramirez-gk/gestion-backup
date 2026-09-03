"use client"

/**
 * Mono Rounded Bar (Amicro, adaptado) — columnas píldora con radio completo.
 * Demo original editada: acepta `data` tipado y `colors?[]`; sin toggles de
 * layout ni data demo del sitio upstream.
 */
import { CartesianGrid, Bar, BarChart, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts"

import { MONO_AXIS_TICK, MONO_GRID_STROKE, MonoChartTooltipContent } from "./mono-chart-tooltip"

export type MonoBarPoint = { label: string; value: number }

interface MonoRoundedBarChartProps {
  data: MonoBarPoint[]
  /** Color de las barras; default foreground del tema. */
  colors?: string[]
  /**
   * Color por punto (en orden): pinta cada barra con su propio color vía
   * `<Cell>` (mismo patrón que mono-rounded-donut). Opcional — si un punto
   * no tiene color usa `colors[0]`. Sirve para destacar un extremo del
   * ranking (p.ej. el peor en rojo/ámbar) sin romper la API actual.
   */
  pointColors?: string[]
  height?: number
  /**
   * Orientación: columnas verticales (default) o barras horizontales —
   * útil para rankings con labels largos (p.ej. títulos de iniciativa).
   */
  layout?: "vertical" | "horizontal"
  /** Nombre de la serie visible en el tooltip (default "Valor"). */
  seriesName?: string
  /** Formatea el valor del tooltip (p. ej. duraciones humanizadas). */
  formatTooltipValue?: (value: string | number) => string
}

export function MonoRoundedBarChart({
  data,
  colors,
  pointColors,
  height = 220,
  layout = "vertical",
  seriesName = "Valor",
  formatTooltipValue,
}: MonoRoundedBarChartProps) {
  const fill = colors?.[0] ?? "var(--foreground)"
  const horizontal = layout === "horizontal"

  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart
        data={data}
        layout={horizontal ? "vertical" : "horizontal"}
        margin={horizontal ? { top: 4, right: 24, bottom: 0, left: 0 } : { top: 12, right: 12, left: -18, bottom: 0 }}
      >
        <CartesianGrid
          strokeDasharray="2 2"
          stroke={MONO_GRID_STROKE}
          {...(horizontal ? { horizontal: false as const } : { vertical: false as const })}
        />
        {horizontal ? (
          <>
            <XAxis type="number" allowDecimals={false} tickLine={false} axisLine={false} tick={MONO_AXIS_TICK} />
            <YAxis
              type="category"
              dataKey="label"
              width={128}
              tickLine={false}
              axisLine={false}
              tick={MONO_AXIS_TICK}
            />
          </>
        ) : (
          <>
            <XAxis dataKey="label" tickLine={false} axisLine={false} tick={MONO_AXIS_TICK} />
            <YAxis allowDecimals={false} tickLine={false} axisLine={false} tick={MONO_AXIS_TICK} />
          </>
        )}
        <Tooltip
          content={<MonoChartTooltipContent formatValue={formatTooltipValue ? (value) => formatTooltipValue(value) : undefined} />}
          cursor={{ fill: "var(--foreground)", opacity: 0.04 }}
        />
        <Bar
          dataKey="value"
          name={seriesName}
          fill={fill}
          radius={[8, 8, 8, 8]}
          barSize={horizontal ? 13 : 16}
          isAnimationActive
          animationDuration={800}
        >
          {pointColors
            ? data.map((point, index) => (
                <Cell key={`${point.label}-${index}`} fill={pointColors[index] ?? fill} />
              ))
            : null}
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  )
}
