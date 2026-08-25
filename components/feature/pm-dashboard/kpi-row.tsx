import { Card, CardContent } from "@/components/ui/card"
import { MonoRoundedKpiCardChart } from "@/components/ui/mono-rounded-kpi"
import { PM_SEMANTIC } from "./mono-charts"
import type { PmDashboardData } from "@/lib/services/pm-dashboard"

type KpiRowProps = {
  kpis: PmDashboardData["kpis"]
  /** Series para las sparklines de puntualidad/tareas (pm-ui-revamp). */
  daily: PmDashboardData["ingresos"]["daily"]
  tasksDaily: PmDashboardData["tasksDaily"]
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
export function KpiRow({ kpis, daily, tasksDaily }: KpiRowProps) {
  const items = [
    { label: "Activos", value: String(kpis.activos), hint: "miembros", series: [] as number[] },
    { label: "Presentes hoy", value: String(kpis.presentesHoy), hint: "marcaciones", series: [] as number[] },
    {
      label: "Puntualidad",
      value: kpis.puntualidadPct === null ? "—" : `${kpis.puntualidadPct}%`,
      hint: "a horario",
      series: puntualidadSeries(daily),
      color: PM_SEMANTIC.onTime,
    },
    { label: "Asignadas", value: String(kpis.asignadas), hint: "período", series: tasksDaily.map((t) => t.assigned) },
    { label: "Sin abrir", value: String(kpis.sinAbrir), hint: "período", series: tasksDaily.map((t) => t.unopened) },
    {
      label: "Baches",
      value: `${kpis.bachesMinutos} min`,
      hint: "sobre umbral",
      series: [] as number[],
      color: PM_SEMANTIC.late,
    },
  ]

  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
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
