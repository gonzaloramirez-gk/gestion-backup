import { CalendarCheckIcon, ClipboardListIcon, ClockIcon, HourglassIcon, InboxIcon, UsersIcon } from "lucide-react"

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import type { PmDashboardData } from "@/lib/services/pm-dashboard"

type KpiRowProps = {
  kpis: PmDashboardData["kpis"]
}

const KPI_COLORS = {
  activos: "text-blue-500",
  presentes: "text-green-500",
  puntualidad: "text-emerald-500",
  asignadas: "text-violet-500",
  sinAbrir: "text-amber-500",
  baches: "text-destructive",
} as const

/**
 * Fila de KPIs del bento: activos, presentes hoy, puntualidad %, tareas
 * asignadas, sin abrir y baches del período (minutos sobre el umbral).
 */
export function KpiRow({ kpis }: KpiRowProps) {
  const items = [
    { label: "Activos", value: String(kpis.activos), icon: UsersIcon, color: KPI_COLORS.activos },
    { label: "Presentes hoy", value: String(kpis.presentesHoy), icon: CalendarCheckIcon, color: KPI_COLORS.presentes },
    { label: "Puntualidad", value: kpis.puntualidadPct === null ? "—" : `${kpis.puntualidadPct}%`, icon: ClockIcon, color: KPI_COLORS.puntualidad },
    { label: "Asignadas", value: String(kpis.asignadas), icon: ClipboardListIcon, color: KPI_COLORS.asignadas },
    { label: "Sin abrir", value: String(kpis.sinAbrir), icon: InboxIcon, color: KPI_COLORS.sinAbrir },
    { label: "Baches", value: `${kpis.bachesMinutos} min`, icon: HourglassIcon, color: KPI_COLORS.baches },
  ]

  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
      {items.map((item) => (
        <Card key={item.label} size="sm">
          <CardHeader>
            <CardTitle className="flex items-center gap-1.5 text-sm font-medium text-muted-foreground">
              <item.icon className={`size-4 ${item.color}`} aria-hidden />
              {item.label}
            </CardTitle>
          </CardHeader>
          <CardContent className="pt-0 text-2xl font-bold tabular-nums text-foreground">{item.value}</CardContent>
        </Card>
      ))}
    </div>
  )
}