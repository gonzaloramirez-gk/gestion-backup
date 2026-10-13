"use client"

/**
 * Comparativo "% de trabajo por hora" (/analytics, S10): área con una curva
 * por serie sobre las 24 horas ART — cada curva es el % de SU tiempo bruto
 * que ocurrió en esa hora (atribución por hora de INICIO, misma convención
 * de los gráficos por franja). Selección (célula o usuario) contra el
 * promedio de la iniciativa; sin selección, solo la iniciativa.
 */
import { MonoRoundedAreaChart } from "@/components/ui/mono-rounded-area"

function toPercent(seconds: number[], total: number): number[] {
  if (total <= 0) return seconds.map(() => 0)
  return seconds.map((value) => Math.round((value / total) * 1000) / 10)
}

export function InitiativeTimesHourlyChart({
  totalSeconds,
  selectionSeconds,
  selectionLabel,
}: {
  totalSeconds: number[]
  selectionSeconds?: number[] | null
  selectionLabel?: string | null
}) {
  const totalSum = totalSeconds.reduce((sum, value) => sum + value, 0)
  const hasSelection = (selectionSeconds?.length ?? 0) > 0 && (selectionLabel?.length ?? 0) > 0
  const selectionSum = hasSelection ? selectionSeconds!.reduce((sum, value) => sum + value, 0) : 0
  const totalPct = toPercent(totalSeconds, totalSum)
  const selectionPct = hasSelection ? toPercent(selectionSeconds!, selectionSum) : null

const data = Array.from({ length: 24 }, (_, hour) => {
  const point: Record<string, string | number> = { label: String(hour), iniciativa: totalPct[hour] ?? 0 }
  if (hasSelection) point.seleccion = selectionPct![hour] ?? 0
  return point
})

  const series = [
    ...(hasSelection ? [{ key: "seleccion", label: `${selectionLabel} (% de su bruto)` }] : []),
    { key: "iniciativa", label: "Iniciativa (% del bruto total)" },
  ]

  return <MonoRoundedAreaChart data={data} xKey="label" series={series} height={240} />
}
