"use client"

/**
 * Mono Rounded Bar (Amicro, adaptado) — columnas píldora con radio completo.
 * Demo original editada: acepta `data` tipado y `colors?[]`; sin toggles de
 * layout ni data demo del sitio upstream.
 */
import { CartesianGrid, Bar, BarChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts"

import { MONO_AXIS_TICK, MONO_GRID_STROKE, MonoChartTooltipContent } from "./mono-chart-tooltip"

export type MonoBarPoint = { label: string; value: number }

interface MonoRoundedBarChartProps {
  data: MonoBarPoint[]
  /** Color de las barras; default foreground del tema. */
  colors?: string[]
  height?: number
  /**
   * Orientación: columnas verticales (default) o barras horizontales —
   * útil para rankings con labels largos (p.ej. títulos de iniciativa).
   */
  layout?: "vertical" | "horizontal"
}

export function MonoRoundedBarChart({ data, colors, height = 220, layout = "vertical" }: MonoRoundedBarChartProps) {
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
        <Tooltip content={<MonoChartTooltipContent />} cursor={{ fill: "var(--foreground)", opacity: 0.04 }} />
        <Bar
          dataKey="value"
          name="Valor"
          fill={fill}
          radius={[8, 8, 8, 8]}
          barSize={horizontal ? 13 : 16}
          isAnimationActive
          animationDuration={800}
        />
      </BarChart>
    </ResponsiveContainer>
  )
}
