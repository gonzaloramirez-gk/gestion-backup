"use client"

/**
 * Mono Rounded Line (Amicro, adaptado) — spline suave con caps redondeados.
 * Demo original editada: acepta `data` tipado y `colors?[]`; sin data demo,
 * sin chrome del sitio y sin dependencias del repo upstream (tooltip e
 * isMobile propios del proyecto). Colores vía tokens CSS → theme-agnostic.
 */
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts"

import { MONO_AXIS_TICK, MONO_GRID_STROKE, MonoChartTooltipContent } from "./mono-chart-tooltip"

export type MonoLinePoint = { label: string; value: number }

interface MonoRoundedLineChartProps {
  data: MonoLinePoint[]
  /** Color de la línea; default foreground del tema. */
  colors?: string[]
  height?: number
}

export function MonoRoundedLineChart({ data, colors, height = 220 }: MonoRoundedLineChartProps) {
  const stroke = colors?.[0] ?? "var(--foreground)"

  return (
    <ResponsiveContainer width="100%" height={height}>
      <LineChart data={data} margin={{ top: 12, right: 12, left: -18, bottom: 0 }}>
        <CartesianGrid strokeDasharray="3 3" vertical={false} stroke={MONO_GRID_STROKE} />
        <XAxis dataKey="label" tickLine={false} axisLine={false} tick={MONO_AXIS_TICK} />
        <YAxis tickLine={false} axisLine={false} tick={MONO_AXIS_TICK} />
        <Tooltip content={<MonoChartTooltipContent />} cursor={{ stroke: MONO_GRID_STROKE }} />
        <Line
          type="monotone"
          dataKey="value"
          name="Valor"
          stroke={stroke}
          strokeWidth={2.5}
          strokeLinecap="round"
          strokeLinejoin="round"
          dot={false}
          activeDot={{
            r: 5,
            fill: stroke,
            stroke: "var(--background)",
            strokeWidth: 2,
          }}
          isAnimationActive
          animationDuration={800}
        />
      </LineChart>
    </ResponsiveContainer>
  )
}
