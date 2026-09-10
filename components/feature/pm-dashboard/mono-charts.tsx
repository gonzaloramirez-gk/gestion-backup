"use client"

/**
 * PmChart — wrapper declarativo de los mono-charts para el bento /pm
 * (design pm-ui-revamp): un solo punto que mapea datos del service
 * (`PmDashboardData`) a los componentes mono-rounded-* adaptados.
 * Los bloques describen QUÉ graficar (kind + data) y acá vive el CÓMO.
 *
 * Colores: los charts son monocromos por ADN Amicro; los únicos colores no
 * mono del dashboard son los semánticos on-time/late (verde/rojo, mismos hex
 * que usaba IngresosBlock con recharts).
 */
import type { MonoAreaRow } from "@/components/ui/mono-rounded-area"
import { MonoRoundedAreaChart } from "@/components/ui/mono-rounded-area"
import type { MonoBarPoint } from "@/components/ui/mono-rounded-bar"
import { MonoRoundedBarChart } from "@/components/ui/mono-rounded-bar"
import type { MonoDonutSegment } from "@/components/ui/mono-rounded-donut"
import { MonoRoundedDonutChart } from "@/components/ui/mono-rounded-donut"
import type { MonoLinePoint } from "@/components/ui/mono-rounded-line"
import { MonoRoundedLineChart } from "@/components/ui/mono-rounded-line"
import type { MonoStackedRow, MonoStackedSeries } from "@/components/ui/mono-rounded-stacked-bar"
import { MonoRoundedStackedBarChart } from "@/components/ui/mono-rounded-stacked-bar"

/** Semánticos del dominio (design: PM_SEMANTIC): puntualidad + bache justificado. */
export const PM_SEMANTIC = {
  onTime: "#22c55e",
  late: "#ef4444",
  /** Bache justificado: azul, consistente con `text-blue-600 dark:text-blue-400`. */
  justified: "#3b82f6",
} as const

export type PmChartSpec =
  /** Línea simple — tendencia de puntualidad (% a horario por día). */
  | { kind: "line"; data: MonoLinePoint[]; colors?: string[] }
  /**
   * Barras píldora — histograma horario o ranking por célula. `layout:
   * "horizontal"` para rankings con labels largos (títulos de iniciativa).
   */
  | { kind: "bar"; data: MonoBarPoint[]; colors?: string[]; layout?: "vertical" | "horizontal" }
  /** Donut — distribución geográfica de accesos o baches por persona. */
  | {
      kind: "donut"
      data: MonoDonutSegment[]
      colors?: string[]
      onSegmentClick?: (segment: MonoDonutSegment, index: number) => void
    }

interface PmChartProps {
  spec: PmChartSpec
  height?: number
}

export function PmChart({ spec, height }: PmChartProps) {
  switch (spec.kind) {
    case "line":
      return <MonoRoundedLineChart data={spec.data} colors={spec.colors} height={height} />
    case "bar":
      return <MonoRoundedBarChart data={spec.data} colors={spec.colors} layout={spec.layout} height={height} />
    case "donut":
      return (
        <MonoRoundedDonutChart
          data={spec.data}
          colors={spec.colors}
          onSegmentClick={spec.onSegmentClick}
          height={height}
        />
      )
  }
}

export type { MonoAreaRow, MonoStackedRow, MonoStackedSeries }
export { MonoRoundedAreaChart, MonoRoundedStackedBarChart }
