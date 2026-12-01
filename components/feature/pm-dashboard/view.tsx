"use client"

/**
 * Vista del bento /pm — client SOLO visual: recibe los datos ya agregados
 * del service (server-first) y renderiza zona roja, KPIs y bloques.
 * Los filtros son un form GET server-first (cambia searchParams → el server
 * re-renderiza con los agregados). La navegación por célula (drilldown
 * /pm/[userId]) vive en el navbar — menú "Células".
 *
 * pm-ui-revamp: entrada escalonada del bento con motion (Apple-like, ease
 * out-expo) y los bloques nuevos de analítica de accesos + tendencia.
 */
import Link from "next/link"
import { motion } from "motion/react"
import { FilterIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect } from "@/components/ui/native-select"
import { KpiRow } from "./kpi-row"
import { AusentesCard, GapsRankingCard, LateLoginsCard } from "./alert-cards"
import {
  AccessGeoBlock,
  AccessHourBlock,
  IniciativasBlock,
  IngresosBlock,
  LogsBlock,
  PuntualidadTrendBlock,
  TrabajoPorIniciativaBlock,
} from "./blocks"
import { LicensesWeekBlock } from "./licenses-week-block"
import { PmJustificationsBlock } from "./justifications-block"
import type { LicensesWeekDay } from "@/lib/services/peopleforce"
import type { PmDashboardData, PmFilters } from "@/lib/services/pm-dashboard"
import type { EmployeeWarning } from "@/lib/db/repos/employee-late-warnings"
import type { JustificationSupervisorGroup } from "@/lib/db/repos/gap-justifications-switch"
import type { JustificationSummarySupervisor } from "@/lib/domain/pm-justifications"
import { EmployeeWarningsBlock } from "./employee-warnings-block"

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
  /** Mini calendario Lu..Vi con las licencias oficiales de la semana. */
  licensesWeek: LicensesWeekDay[]
  employeeWarnings?: EmployeeWarning[]
  /** Justificaciones del rango, agrupadas por supervisor (una query en /pm). */
  justifications: JustificationSupervisorGroup[]
  /** Supervisores reales (incluye a los que tienen 0 justificaciones). */
  supervisors: JustificationSummarySupervisor[]
}

export function PmDashboardView({
  data,
  filters,
  celulas,
  licensesWeek,
  employeeWarnings = [],
  justifications,
  supervisors,
}: PmDashboardViewProps) {
  return (
    <motion.div variants={BENTO_CONTAINER} initial="hidden" animate="visible" className="space-y-8">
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
          {/* nativeButton=false: render es un <Link>, no un <button> nativo (base-ui). */}
          <Button variant="ghost" size="sm" nativeButton={false} render={<Link href="/pm" />}>
            Hoy
          </Button>
        </form>
      </BentoItem>

      <BentoItem>
        <KpiRow kpis={data.kpis} daily={data.ingresos.daily} iniciativas={data.iniciativas} />
      </BentoItem>

      <BentoItem>
        {/* Zona roja: logins tardíos + ausentes + licencias de la semana.
            Stretch default: las tres cards con la MISMA altura y scroll propio. */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <LateLoginsCard lateLogins={data.redZone.lateLogins} accessLogs={data.accessLogs} />
          <AusentesCard ausentes={data.ausentes} date={filters.hasta} />
          <LicensesWeekBlock days={licensesWeek} />
        </div>
      </BentoItem>

      <BentoItem>
        {/* Ranking de baches: general por defecto (top de los más grandes),
            con selector para filtrar por iniciativa. */}
        <GapsRankingCard
          insights={data.gapInsights}
          topBaches={data.topBaches}
          iniciativas={data.iniciativas}
          filters={filters}
        />
      </BentoItem>

      <BentoItem>
        <PmJustificationsBlock
          desde={filters.desde}
          hasta={filters.hasta}
          celula={filters.celula ?? null}
          supervisors={supervisors}
          groups={justifications}
        />
      </BentoItem>

      <BentoItem>
        <TrabajoPorIniciativaBlock trabajo={data.trabajoPorIniciativa} hasta={filters.hasta} celula={filters.celula ?? null} />
      </BentoItem>

      {/* Accesos por ubicación: fila propia a ancho completo. */}
      <BentoItem>
        <AccessGeoBlock accessByGeo={data.accessByGeo} accessByGeoPeople={data.accessByGeoPeople} />
      </BentoItem>

      <BentoItem>
        <IngresosBlock ingresos={data.ingresos} />
      </BentoItem>

      <BentoItem>
        <AccessHourBlock accessByHour={data.accessByHour} />
      </BentoItem>

      <BentoItem>
        <PuntualidadTrendBlock ingresos={data.ingresos} />
      </BentoItem>

      <BentoItem>
        <IniciativasBlock iniciativas={data.iniciativas} />
      </BentoItem>

      <BentoItem>
        <LogsBlock accessLogs={data.accessLogs} />
      </BentoItem>
      <BentoItem>
        <EmployeeWarningsBlock logs={employeeWarnings} />
      </BentoItem>
    </motion.div>
  )
}
