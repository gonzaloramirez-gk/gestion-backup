"use client"

/**
 * Mono Rounded Area (Amicro, adaptado) — ondas curvas con degradé suave.
 * Demo original editada: acepta `data` genérico + claves de serie
 * declarativas y `colors?[]`; el id de cada gradiente es único por instancia
 * (useId) y sin chrome ni dependencias del sitio upstream.
 */
import { useId } from "react"
import { Area, AreaChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts"

import {
  MONO_AXIS_TICK,
  MONO_GRID_STROKE,
  MonoChartTooltipContent,
  type MonoTooltipContentProps,
} from "./mono-chart-tooltip"

export type MonoAreaRow = Record<string, string | number>
export type MonoAreaSeries = { key: string; label: string }

interface MonoRoundedAreaChartProps {
  data: MonoAreaRow[]
  xKey: string
  series: MonoAreaSeries[]
  /** Un color por serie (en orden); default rampa de opacidad mono. */
  colors?: string[]
  height?: number
  /**
   * Dominio FIJO del eje Y (`[0, yMax]`). Ausente = comportamiento actual
   * (recharts lo escala solo). Pensado para que cambiar el selector de series
   * no re-escale la escala.
   */
  yDomain?: [number, number]
  /** Cantidad de ticks del eje Y. Ausente = automático de recharts. */
  yTickCount?: number
  /** Transforma el label del tooltip (p. ej. aclarar minutos de la franja). */
  tooltipLabel?: (label: string) => string
}

/** Rampa mono cuando no hay colores semánticos (ADN del demo original). */
const MONO_RAMP = [
  "var(--foreground)",
  "color-mix(in srgb, var(--foreground) 55%, transparent)",
  "color-mix(in srgb, var(--foreground) 25%, transparent)",
]

function MonoAreaLayer({ gradientId, stroke }: { gradientId: string; stroke: string }) {
  return (
    <defs>
      <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stopColor={stroke} stopOpacity={0.25} />
        <stop offset="100%" stopColor={stroke} stopOpacity={0} />
      </linearGradient>
    </defs>
  )
}

export function MonoRoundedAreaChart({
  data,
  xKey,
  series,
  colors,
  height = 220,
  yDomain,
  yTickCount,
  tooltipLabel,
}: MonoRoundedAreaChartProps) {
  const palette = colors ?? MONO_RAMP
  const uid = useId().replace(/:/g, "")

  return (
    <ResponsiveContainer width="100%" height={height}>
      <AreaChart data={data} margin={{ top: 12, right: 12, left: -18, bottom: 0 }}>
        {series.map((s, i) => (
          <MonoAreaLayer key={`grad-${s.key}`} gradientId={`${uid}-${s.key}`} stroke={palette[i % palette.length]} />
        ))}
        <CartesianGrid strokeDasharray="2 2" vertical={false} stroke={MONO_GRID_STROKE} />
        <XAxis dataKey={xKey} tickLine={false} axisLine={false} tick={MONO_AXIS_TICK} />
        <YAxis
          allowDecimals={false}
          tickLine={false}
          axisLine={false}
          tick={MONO_AXIS_TICK}
          {...(yDomain ? { domain: yDomain } : null)}
          {...(yTickCount !== undefined ? { tickCount: yTickCount } : null)}
        />
        <Tooltip
          content={(props) => {
            const injected = props as unknown as MonoTooltipContentProps
            const label = injected.label
            const shownLabel =
              tooltipLabel && label !== undefined && label !== ""
                ? tooltipLabel(String(label))
                : label
            return (
              <MonoChartTooltipContent
                active={injected.active}
                payload={injected.payload}
                label={shownLabel}
              />
            )
          }}
          cursor={{ stroke: MONO_GRID_STROKE }}
        />
        <Legend iconType="circle" iconSize={8} wrapperStyle={{ fontSize: 11, color: "var(--muted-foreground)" }} />
        {series.map((s, i) => (
          <Area
            key={s.key}
            type="monotone"
            dataKey={s.key}
            name={s.label}
            stroke={palette[i % palette.length]}
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
            fill={`url(#${uid}-${s.key})`}
            fillOpacity={1}
            isAnimationActive
            animationDuration={900}
          />
        ))}
      </AreaChart>
    </ResponsiveContainer>
  )
}
