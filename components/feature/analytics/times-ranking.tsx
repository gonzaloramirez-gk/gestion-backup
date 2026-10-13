"use client"

/**
 * Ranking por usuario (/analytics, S6): barras horizontales del tiempo NETO
 * (kit mono de la casa). Client solo por el formateador de tooltip — el server
 * pasa filas planas {nombre, netoSegundos}.
 */
import { MonoRoundedBarChart } from "@/components/ui/mono-rounded-bar"
import { formatDuration, truncateLabel } from "@/components/feature/seguimiento/format"

export type InitiativeTimesRankingRow = {
  name: string
  netoSeconds: number
}

export function InitiativeTimesRanking({ rows }: { rows: InitiativeTimesRankingRow[] }) {
  if (rows.length === 0) return null
  const data = rows.map((row) => ({ label: truncateLabel(row.name, 18), value: row.netoSeconds }))
  return (
    <MonoRoundedBarChart
      data={data}
      layout="horizontal"
      height={Math.max(140, rows.length * 34)}
      seriesName="Neto"
      formatTooltipValue={(value) => formatDuration(Number(value))}
    />
  )
}
