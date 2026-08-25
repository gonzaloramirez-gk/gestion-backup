"use client"

/**
 * Vista del bento /pm — client SOLO visual: recibe los datos ya agregados
 * del service (server-first) y renderiza zona roja, KPIs y bloques.
 * Los filtros son un form GET server-first (cambia searchParams → el server
 * re-renderiza con los agregados). El strip de supervisores preserva la
 * navegación al drilldown /pm/[userId].
 *
 * pm-ui-revamp: entrada escalonada del bento con motion (Apple-like, ease
 * out-expo) y los bloques nuevos de analítica de accesos + tendencia.
 */
import Link from "next/link"
import { motion } from "motion/react"
import { ArrowUpRightIcon, FilterIcon, UsersIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect } from "@/components/ui/native-select"
import { KpiRow } from "./kpi-row"
import { RedZoneCards } from "./alert-cards"
import {
  AccessGeoBlock,
  AccessHourBlock,
  BachesBlock,
  IniciativasBlock,
  IngresosBlock,
  LogsBlock,
  PuntualidadTrendBlock,
  TareasDiariasBlock,
} from "./blocks"
import type { PmDashboardData, PmFilters } from "@/lib/services/pm-dashboard"

/** Entrada escalonada: contenedor orquesta el stagger, cada item sube+fade. */
const BENTO_CONTAINER = {
  hidden: {},
  visible: { transition: { staggerChildren: 0.06, delayChildren: 0.05 } },
}

const BENTO_ITEM = {
  hidden: { opacity: 0, y: 16 },
  visible: {
    opacity: 1,
    y: 0,
    transition: { duration: 0.45, ease: [0.16, 1, 0.3, 1] as const },
  },
}

function BentoItem({ children }: { children: React.ReactNode }) {
  return (
    <motion.div variants={BENTO_ITEM}>
      {children}
    </motion.div>
  )
}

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
    <motion.div variants={BENTO_CONTAINER} initial="hidden" animate="visible" className="space-y-6">
      {/* Filtros fecha/rango + célula (GET → el server re-renderiza) */}
      <BentoItem>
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
      </BentoItem>

      {/* Strip de supervisores — drilldown /pm/[userId] preservado */}
      {supervisores.length > 0 ? (
        <BentoItem>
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
                <ArrowUpRightIcon
                  className="size-3 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5"
                  aria-hidden
                />
              </Link>
            ))}
          </div>
        </BentoItem>
      ) : null}

      <BentoItem>
        <KpiRow kpis={data.kpis} daily={data.ingresos.daily} tasksDaily={data.tasksDaily} />
      </BentoItem>

      <BentoItem>
        <RedZoneCards redZone={data.redZone} />
      </BentoItem>

      <BentoItem>
        <IngresosBlock ingresos={data.ingresos} />
      </BentoItem>

      {/* Analítica de accesos: histograma horario ancho + donut geo */}
      <BentoItem>
        <div className="grid grid-cols-1 gap-3 xl:grid-cols-3">
          <AccessHourBlock accessByHour={data.accessByHour} className="xl:col-span-2" />
          <AccessGeoBlock accessByGeo={data.accessByGeo} />
        </div>
      </BentoItem>

      <BentoItem>
        <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
          <PuntualidadTrendBlock ingresos={data.ingresos} />
          <TareasDiariasBlock tasksDaily={data.tasksDaily} />
        </div>
      </BentoItem>

      <BentoItem>
        <IniciativasBlock iniciativas={data.iniciativas} />
      </BentoItem>

      <BentoItem>
        <LogsBlock accessLogs={data.accessLogs} />
      </BentoItem>

      <BentoItem>
        <BachesBlock baches={data.baches} />
      </BentoItem>
    </motion.div>
  )
}
