"use client"

/**
 * Mono Rounded KPI Card (Amicro, adaptado) — stat con sparkline embebida.
 * Demo original editada: acepta label/value/hint + `data` numérico y
 * `colors?[]`; sin valores demo ni chrome del sitio upstream. La tarjeta
 * (borde, fondo) la aporta el Card del proyecto.
 */
import { useId } from "react"
import { Area, AreaChart, ResponsiveContainer } from "recharts"

import { cn } from "@/lib/utils"

interface MonoRoundedKpiCardChartProps {
  label: string
  value: string
  hint?: string
  /** Muestras de la sparkline (solo números). */
  data: number[]
  /** Color de la sparkline; default foreground del tema. */
  colors?: string[]
  /** Tono del valor: danger → rojo semántico (alertas, p. ej. "En cero"). */
  tone?: "default" | "danger"
}

export function MonoRoundedKpiCardChart({ label, value, hint, data, colors, tone = "default" }: MonoRoundedKpiCardChartProps) {
  const stroke = colors?.[0] ?? "var(--foreground)"
  const gradientId = `${useId().replace(/:/g, "")}-mono-kpi-gradient`
  const points = data.map((v, i) => ({ i, v }))

  return (
    <div className="flex h-full flex-col justify-between gap-2">
      <div className="flex min-h-8 flex-col gap-0.5">
        <span className="text-xs leading-snug font-medium break-words text-muted-foreground">{label}</span>
        {hint ? <span className="text-xs leading-snug break-words text-muted-foreground/80">{hint}</span> : null}
      </div>
      <div
        className={cn(
          "text-[28px] leading-tight font-bold tracking-tight break-words tabular-nums",
          tone === "danger" ? "text-destructive" : "text-foreground",
        )}
      >
        {value}
      </div>
      {points.length > 1 ? (
        <div className="h-12 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={points} margin={{ top: 4, right: 0, bottom: 0, left: 0 }}>
              <defs>
                <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={stroke} stopOpacity={0.3} />
                  <stop offset="100%" stopColor={stroke} stopOpacity={0} />
                </linearGradient>
              </defs>
              <Area
                type="monotone"
                dataKey="v"
                name={label}
                stroke={stroke}
                strokeWidth={2}
                strokeLinecap="round"
                fill={`url(#${gradientId})`}
                isAnimationActive
                animationDuration={800}
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      ) : null}
    </div>
  )
}
