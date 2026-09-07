import { Card, CardContent } from "@/components/ui/card"
import { MonoRoundedKpiCardChart } from "@/components/ui/mono-rounded-kpi"
import { PM_SEMANTIC } from "./mono-charts"
import type { PmDashboardData } from "@/lib/services/pm-dashboard"

type KpiRowProps = {
  kpis: PmDashboardData["kpis"]
  /** Series para las sparklines de puntualidad (pm-ui-revamp). */
  daily: PmDashboardData["ingresos"]["daily"]
  /** Iniciativas del día `hasta` (Sheets + Supabase) — cuenta las activas. */
  iniciativas: PmDashboardData["iniciativas"]
}

/** % a horario por día (solo días con primeros ingresos). */
function puntualidadSeries(daily: KpiRowProps["daily"]): number[] {
  return daily
    .filter((d) => d.onTime + d.late > 0)
    .map((d) => Math.round((d.onTime / (d.onTime + d.late)) * 100))
}

/**
 * Fila de KPIs del bento estilo Apple: stat + sparkline mono (Amicro).
 * Sin iconos ni colores por-card: monocromo salvo los semánticos
 * (puntualidad verde / baches rojos — PM_SEMANTIC).
 */
export function KpiRow({ kpis, daily, iniciativas }: KpiRowProps) {
  const iniciativasActivas = iniciativas.filter((i) => i.doneToday > 0).length
  const items = [
    { label: "Activos", value: String(kpis.activos), hint: "miembros", series: [] as number[] },
    { label: "Activos hoy", value: String(kpis.presentesHoy), hint: "marcaciones", series: [] as number[] },
    {
      label: "Puntualidad",
      value: kpis.puntualidadPct === null ? "—" : `${kpis.puntualidadPct}%`,
      hint: "a horario",
      series: puntualidadSeries(daily),
      color: PM_SEMANTIC.onTime,
    },
    { label: "Iniciativas", value: String(iniciativasActivas), hint: "activas hoy", series: [] as number[] },
    {
      label: "Baches",
      value: `${kpis.bachesMinutos} min`,
      hint: "sobre umbral",
      series: [] as number[],
      color: PM_SEMANTIC.late,
    },
  ]

  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5">
      {items.map((item) => (
        <Card key={item.label} size="sm">
          <CardContent>
            <MonoRoundedKpiCardChart
              label={item.label}
              value={item.value}
              hint={item.hint}
              data={item.series}
              colors={"color" in item && item.color ? [item.color] : undefined}
            />
          </CardContent>
        </Card>
      ))}
    </div>
  )
}