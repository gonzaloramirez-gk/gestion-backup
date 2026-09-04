"use client"

/**
 * Mono Rounded Donut (Amicro, adaptado) — anillo con caps redondeados y
 * callout central. Demo original editada: acepta `data` tipado y `colors?[]`
 * (semánticos on-time/late); sin data demo ni footer del sitio upstream.
 */
import { useState } from "react"
import { Cell, Pie, PieChart, ResponsiveContainer, Tooltip } from "recharts"

import { MonoChartTooltipContent } from "./mono-chart-tooltip"

export type MonoDonutSegment = { name: string; value: number }

interface MonoRoundedDonutChartProps {
  data: MonoDonutSegment[]
  /** Un color por segmento (en orden); default rampa de opacidad mono. */
  colors?: string[]
  height?: number
  /** Click en un segmento (backing data de la zona roja). */
  onSegmentClick?: (segment: MonoDonutSegment, index: number) => void
  /** Formatea el valor del tooltip (p. ej. duraciones humanizadas). */
  formatTooltipValue?: (value: string | number) => string
}

/** Rampa mono decreciente (ADN del demo original) para N segmentos. */
function monoRamp(index: number, total: number): string {
  const opacity = Math.max(1 - index * (0.8 / Math.max(total - 1, 1)), 0.2)
  return `color-mix(in srgb, var(--foreground) ${Math.round(opacity * 100)}%, transparent)`
}

export function MonoRoundedDonutChart({ data, colors, height = 220, onSegmentClick, formatTooltipValue }: MonoRoundedDonutChartProps) {
  const [hoverIndex, setHoverIndex] = useState<number | null>(null)
  const total = data.reduce((acc, seg) => acc + seg.value, 0)

  return (
    <div className="relative w-full" style={{ height }}>
      <ResponsiveContainer width="100%" height="100%">
        <PieChart>
          <Tooltip
            content={
              <MonoChartTooltipContent
                formatValue={formatTooltipValue ? (value) => formatTooltipValue(value) : undefined}
              />
            }
          />
          <Pie
            data={data}
            dataKey="value"
            nameKey="name"
            cx="50%"
            cy="50%"
            innerRadius={58}
            outerRadius={86}
            paddingAngle={6}
            cornerRadius={8}
            onMouseEnter={(_, idx) => setHoverIndex(idx)}
            onMouseLeave={() => setHoverIndex(null)}
            isAnimationActive
            animationDuration={900}
          >
            {data.map((seg, index) => (
              <Cell
                key={`${seg.name}-${index}`}
                fill={colors?.[index] ?? monoRamp(index, data.length)}
                stroke="var(--card)"
                strokeWidth={2}
                onClick={() => onSegmentClick?.(seg, index)}
                style={{
                  transform: hoverIndex === index ? "scale(1.05)" : "scale(1)",
                  transformOrigin: "center center",
                  transition: "transform 0.2s cubic-bezier(0.16, 1, 0.3, 1)",
                  cursor: onSegmentClick ? "pointer" : "default",
                }}
              />
            ))}
          </Pie>
        </PieChart>
      </ResponsiveContainer>

      {/* Callout central: valor del segmento en hover o el total */}
      <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
        <span className="text-lg font-bold tabular-nums text-foreground">
          {hoverIndex !== null ? data[hoverIndex]?.value : total}
        </span>
        <span className="max-w-28 truncate text-[10px] text-muted-foreground">
          {hoverIndex !== null ? data[hoverIndex]?.name : "Total"}
        </span>
      </div>
    </div>
  )
}
