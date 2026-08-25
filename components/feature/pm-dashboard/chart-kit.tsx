"use client"

/**
 * Chart-kit config-driven (design D4) — un solo render para los specs
 * `stacked-bar | area | bar-ranking` sobre recharts ^3.8. Los bloques del
 * bento /pm describen QUÉ graficar (spec) y este componente se encarga del
 * CÓMO. Las tablas van por su cuenta (sin recharts).
 */
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts"

/** Spec config-driven del adaptador recharts (design D4) — vive ACÁ y no en
 * el service: describe QUÉ graficar sin acoplar el server a recharts. */
export type ChartSpec =
  | {
      kind: "stacked-bar"
      data: Record<string, string | number>[]
      xKey: string
      series: { key: string; label: string; color: string }[]
    }
  | {
      kind: "area"
      data: Record<string, string | number>[]
      xKey: string
      series: { key: string; label: string; color: string }[]
    }
  | { kind: "bar-ranking"; data: { label: string; value: number }[]; color?: string }

const CHART_STROKE = "var(--border, rgba(128,128,128,0.2))"
const AXIS_TICK = { fontSize: 11, fill: "var(--muted-foreground, #8a8a8a)" }

function ChartTooltip({
  active,
  payload,
  label,
}: {
  active?: boolean
  payload?: ReadonlyArray<{ name?: string | number; value?: string | number; color?: string; dataKey?: string | number }>
  label?: string | number
}) {
  if (!active || !payload || payload.length === 0) return null
  return (
    <div className="rounded-xl border border-foreground/10 bg-background/95 px-3 py-2 text-xs shadow-lg backdrop-blur">
      {label !== undefined ? <p className="mb-1 font-medium text-foreground">{label}</p> : null}
      <div className="space-y-0.5">
        {payload.map((entry, i) => (
          <p key={i} className="flex items-center gap-1.5 text-muted-foreground">
            <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: entry.color }} aria-hidden />
            {String(entry.name ?? entry.dataKey ?? "")}:{" "}
            <span className="font-medium tabular-nums text-foreground">{String(entry.value)}</span>
          </p>
        ))}
      </div>
    </div>
  )
}

export function DashboardChart({ spec, height = 240 }: { spec: ChartSpec; height?: number }) {
  if (spec.kind === "bar-ranking") {
    return (
      <ResponsiveContainer width="100%" height={height}>
        <BarChart data={spec.data} layout="vertical" margin={{ top: 4, right: 16, bottom: 4, left: 8 }}>
          <CartesianGrid strokeDasharray="3 3" stroke={CHART_STROKE} horizontal={false} />
          <XAxis type="number" allowDecimals={false} tick={AXIS_TICK} stroke={CHART_STROKE} />
          <YAxis type="category" dataKey="label" width={96} tick={AXIS_TICK} stroke={CHART_STROKE} />
          <Tooltip content={<ChartTooltip />} cursor={{ fill: "var(--foreground, #fff)" }} />
          <Bar dataKey="value" name="Tardes %" radius={[0, 6, 6, 0]} fill={spec.color ?? "#f59e0b"} />
        </BarChart>
      </ResponsiveContainer>
    )
  }

  const { data, xKey, series } = spec
  const axes = (
    <>
      <CartesianGrid strokeDasharray="3 3" stroke={CHART_STROKE} vertical={false} />
      <XAxis dataKey={xKey} tick={AXIS_TICK} stroke={CHART_STROKE} />
      <YAxis allowDecimals={false} tick={AXIS_TICK} stroke={CHART_STROKE} />
      <Tooltip content={<ChartTooltip />} cursor={{ fill: "var(--foreground, #fff)" }} />
    </>
  )

  if (spec.kind === "area") {
    return (
      <ResponsiveContainer width="100%" height={height}>
        <AreaChart data={data} margin={{ top: 4, right: 16, bottom: 4, left: 8 }}>
          {axes}
          {series.map((s) => (
            <Area
              key={s.key}
              dataKey={s.key}
              name={s.label}
              stackId="1"
              stroke={s.color}
              fill={s.color}
              fillOpacity={0.15}
            />
          ))}
        </AreaChart>
      </ResponsiveContainer>
    )
  }

  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={data} margin={{ top: 4, right: 16, bottom: 4, left: 8 }}>
        {axes}
        {series.map((s) => (
          <Bar key={s.key} dataKey={s.key} name={s.label} stackId="1" fill={s.color} radius={[4, 4, 0, 0]} />
        ))}
      </BarChart>
    </ResponsiveContainer>
  )
}