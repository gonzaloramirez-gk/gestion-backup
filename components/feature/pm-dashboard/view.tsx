"use client"

/**
 * Vista del bento /pm — client SOLO visual: recibe los datos ya agregados
 * del service (server-first) y renderiza zona roja, KPIs y bloques.
 * Los filtros son un form GET server-first (cambia searchParams → el server
 * re-renderiza con los agregados). El strip de supervisores preserva la
 * navegación al drilldown /pm/[userId].
 */
import Link from "next/link"
import { ArrowUpRightIcon, FilterIcon, UsersIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect } from "@/components/ui/native-select"
import { KpiRow } from "./kpi-row"
import { RedZoneCards } from "./alert-cards"
import { BachesBlock, IniciativasBlock, IngresosBlock, LogsBlock, TareasDiariasBlock } from "./blocks"
import type { PmDashboardData, PmFilters } from "@/lib/services/pm-dashboard"

type PmDashboardViewProps = {
  data: PmDashboardData
  filters: PmFilters
  /** Células reales del roster global (para validar/armar el selector). */
  celulas: string[]
  /** Supervisores con su célula — entrada al drilldown /pm/[userId]. */
  supervisores: { userId: string; username: string; celula: string | null }[]
}

export function PmDashboardView({ data, filters, celulas, supervisores }: PmDashboardViewProps) {
  return (
    <div className="space-y-6">
      {/* Filtros fecha/rango + célula (GET → el server re-renderiza) */}
      <form
        method="get"
        action="/pm"
        className="flex flex-wrap items-end gap-3 rounded-2xl border border-foreground/10 bg-card p-4"
      >
        <div className="space-y-1.5">
          <Label htmlFor="desde" className="text-xs text-muted-foreground">
            Desde
          </Label>
          <Input type="date" id="desde" name="desde" defaultValue={filters.desde} className="w-40" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="hasta" className="text-xs text-muted-foreground">
            Hasta
          </Label>
          <Input type="date" id="hasta" name="hasta" defaultValue={filters.hasta} className="w-40" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="celula" className="text-xs text-muted-foreground">
            Célula
          </Label>
          <NativeSelect id="celula" name="celula" defaultValue={filters.celula ?? ""} className="w-44">
            <option value="">Todas</option>
            {celulas.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </NativeSelect>
        </div>
        <Button type="submit" className="gap-1.5">
          <FilterIcon className="size-4" aria-hidden />
          Aplicar
        </Button>
        <Button variant="ghost" size="sm" render={<Link href="/pm" />}>
          Hoy
        </Button>
      </form>

      {/* Strip de supervisores — drilldown /pm/[userId] preservado */}
      {supervisores.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <UsersIcon className="size-4 text-muted-foreground" aria-hidden />
          {supervisores.map((s) => (
            <Link
              key={s.userId}
              href={`/pm/${s.userId}`}
              className="group inline-flex items-center gap-1 rounded-full border border-foreground/10 bg-foreground/5 px-3 py-1 text-sm font-medium text-foreground transition-colors hover:bg-foreground/10"
            >
              {s.username}
              {s.celula ? <span className="text-xs text-muted-foreground">· {s.celula}</span> : null}
              <ArrowUpRightIcon className="size-3 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5" aria-hidden />
            </Link>
          ))}
        </div>
      ) : null}

      <KpiRow kpis={data.kpis} />

      <RedZoneCards redZone={data.redZone} />

      <IngresosBlock ingresos={data.ingresos} />

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
        <TareasDiariasBlock tasksDaily={data.tasksDaily} />
        <IniciativasBlock iniciativas={data.iniciativas} />
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
        <LogsBlock accessLogs={data.accessLogs} />
        <BachesBlock baches={data.baches} />
      </div>
    </div>
  )
}