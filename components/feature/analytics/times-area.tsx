"use client"

/**
 * Serie diaria del rango (/analytics, S9): área por día con Neto, Bache y
 * Justificado en MINUTOS (kit mono de la casa). Solo recibe la serie ya
 * recortada por célula — cero cálculo de negocio acá.
 */
import { MonoRoundedAreaChart } from "@/components/ui/mono-rounded-area"

type DayPoint = {
  date: string
  netoSeconds: number
  bacheSeconds: number
  justSeconds: number
}

function shortDay(iso: string): string {
  const [, month, day] = iso.split("-")
  return `${Number(day)}/${Number(month)}`
}

export function InitiativeTimesArea({ series }: { series: DayPoint[] }) {
  if (series.length === 0) return null
  const data = series.map((point) => ({
    label: shortDay(point.date),
    neto: Math.round(point.netoSeconds / 60),
    bache: Math.round(point.bacheSeconds / 60),
    just: Math.round(point.justSeconds / 60),
  }))
  return (
    <MonoRoundedAreaChart
      data={data}
      xKey="label"
      series={[
        { key: "neto", label: "Neto (min)" },
        { key: "bache", label: "Bache (min)" },
        { key: "just", label: "Justificado (min)" },
      ]}
      height={240}
    />
  )
}
