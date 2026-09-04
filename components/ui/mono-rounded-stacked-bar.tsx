"use client"

/**
 * Mono Rounded Stacked Bar (Amicro, adaptado) — barras apiladas con capas de
 * opacidad mono. Demo original editada: acepta `data` genérico + claves de
 * serie declarativas y `colors?[]` (semánticos on-time/late incluidos).
 */
import { CartesianGrid, Bar, BarChart, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts"

import { MONO_AXIS_TICK, MONO_GRID_STROKE, MonoChartTooltipContent } from "./mono-chart-tooltip"

export type MonoStackedRow = Record<string, string | number>
export type MonoStackedSeries = { key: string; label: string }

interface MonoRoundedStackedBarChartProps {
  data: MonoStackedRow[]
  xKey: string
  series: MonoStackedSeries[]
  /** Un color por serie (en orden); default rampa de opacidad mono. */
  colors?: string[]
  height?: number
  /** Formatea el valor del tooltip (p. ej. duraciones humanizadas). */
  formatTooltipValue?: (value: string | number) => string
}

/** Rampa mono cuando no hay colores semánticos (ADN del demo original). */
const MONO_RAMP = ["var(--foreground)", "color-mix(in srgb, var(--foreground) 55%, transparent)", "color-mix(in srgb, var(--foreground) 25%, transparent)"]

export function MonoRoundedStackedBarChart({ data, xKey, series, colors, height = 220, formatTooltipValue }: MonoRoundedStackedBarChartProps) {
  const palette = colors ?? MONO_RAMP

  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={data} margin={{ top: 12, right: 12, left: -18, bottom: 0 }}>
        <CartesianGrid strokeDasharray="2 2" vertical={false} stroke={MONO_GRID_STROKE} />
        <XAxis
          dataKey={xKey}
          tickLine={false}
          axisLine={false}
          tick={MONO_AXIS_TICK}
          interval={0}
          angle={-18}
          dy={10}
          height={48}
        />
        <YAxis allowDecimals={false} tickLine={false} axisLine={false} tick={MONO_AXIS_TICK} />
        <Tooltip
          content={
            <MonoChartTooltipContent
              formatValue={formatTooltipValue ? (value) => formatTooltipValue(value) : undefined}
            />
          }
          cursor={{ fill: "var(--foreground)", opacity: 0.04 }}
        />
        <Legend iconType="circle" iconSize={8} wrapperStyle={{ fontSize: 11, color: "var(--muted-foreground)" }} />
        {series.map((s, i) => (
          <Bar
            key={s.key}
            dataKey={s.key}
            name={s.label}
            stackId="mono"
            fill={palette[i % palette.length]}
            radius={
              i === series.length - 1 ? [6, 6, 0, 0] : i === 0 ? [0, 0, 6, 6] : [0, 0, 0, 0]
            }
            barSize={18}
            isAnimationActive
            animationDuration={800}
          />
        ))}
      </BarChart>
    </ResponsiveContainer>
  )
}
