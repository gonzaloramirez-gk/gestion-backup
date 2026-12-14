"use client"

/**
 * Vista de /seguimiento — client SOLO visual: recibe el reporte ya agregado
 * del service (server-first) y renderiza filtros, encabezado del día
 * ("Promedio del día": 4 números del día en vista, sin histórico), "Día en
 * línea" (timelines por miembro), tabla con drill-down, gráficos estilo PM
 * (mono-rounded-*) y bucket sin vincular.
 *
 * Filtros server-first (patrón pm-dashboard/view): el form GET y los tabs
 * cambian searchParams (?desde=?hasta=&schema=) y el server re-renderiza. El botón
 * "Actualizar" revalida la ruta (lee de nuevo la DB local; el sync real
 * contra la RPC viene después).
 *
 * Copy: "peor" nunca se dice — es orden + flags ("Focos de hoy",
 * "Necesitan atención").
 */
import { useRouter } from "next/navigation"
import { useMemo, useState, useTransition } from "react"
import { AlertTriangleIcon, CalendarClockIcon, ChevronDownIcon, ChevronRightIcon, RefreshCwIcon } from "lucide-react"
import { toast } from "sonner"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { PM_SEMANTIC } from "@/components/feature/pm-dashboard/mono-charts"
import { MonoRoundedBarChart } from "@/components/ui/mono-rounded-bar"
import { MonoRoundedDonutChart } from "@/components/ui/mono-rounded-donut"
import { MonoRoundedStackedBarChart } from "@/components/ui/mono-rounded-stacked-bar"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { cn } from "@/lib/utils"
import type { DayTimeline, DayTimelineSeverity } from "@/lib/domain/seguimiento"
import { msToArtDaySeconds, sortRankedByTasksDesc } from "@/lib/domain/seguimiento"
import {
  BACHE_MIN_SECONDS,
  SUPABASE_MAX_GAP_TOLERANCE_SECONDS,
  bacheMinutes,
  classifyPieceSeconds,
  excessContributionSeconds,
  excessPeriodOfSecondsOfDay,
  formatBacheMinutes,
  type ExcessPeriod,
} from "@/lib/domain/baches"
import type { SupervisorDailyReport, SupervisorRangeReport } from "@/lib/services/seguimiento"
import type { InitiativeHourlyTasks } from "@/lib/domain/initiative-hourly-tasks"
import { formatArgTime, formatDuration, formatLongDate, memberFlags, truncateLabel } from "./format"
import { InitiativeDayHeader, type HeaderPeriodView } from "./initiative-day-header"
import { DeviationBadges } from "./deviation-badges"
import { classifyDeviation } from "@/lib/domain/initiative-day-deviation"
import {
  computeInitiativeDayHeader,
  formatAvgTasksPerUser,
  initiativePeriodUserStatsFromTimeline,
  type InitiativeDayHeader as InitiativeDayHeaderData,
} from "@/lib/domain/initiative-day-header"
import { MemberDayDialog } from "./member-dialog"
import { MemberTimeline } from "./member-timeline"
import { InitiativeHourlyChart } from "./initiative-hourly-chart"
import { groupTimelineGapsByExcessBucket } from "@/components/feature/baches/excess-by-period"
import { BachePersonDialog } from "@/components/feature/pm-dashboard/detail-dialogs"
import { PersonAvatar } from "@/components/feature/person-avatar"

export type SeguimientoFiltersProps = {
  desde: string
  hasta: string
  /**
   * Filtro concreto (schema_id o task id, UN solo valor); "" solo en empty
   * sin iniciativas.
   */
  schema: string
  /** Célula seleccionada (null = sin filtro explícito). */
  celula: string | null
  /**
   * Grupo de tareas activo (?grupo=, excluyente con celula): viaja como
   * hidden para preservar el scope al cambiar el rango. Ausente en PM.
   */
  grupo?: string | null
  /** Base path del form GET (default /seguimiento; PM usa /pm/seguimiento). */
  basePath?: string
  /** PM read-only: oculta el botón Actualizar (sync solo supervisor). */
  readOnly?: boolean
}

export type SeguimientoReportProps = {
  report: SupervisorDailyReport
  /** true = la iniciativa seleccionada tuvo entregas ese día (scoped, no global). */
  hasMovement: boolean
  fecha: string
  /**
   * Filtro concreto: el reporte/KPIs/timelines/dialog van scoped a la
   * iniciativa seleccionada (single-select, UN solo valor).
   */
  schema: string
  /** Célula seleccionada (null = roster propio, sin célula). */
  celula: string | null
  /** Célula del supervisor (null = sin célula / vista PM). */
  ownCelula: string | null
  /** Miembros de TODAS las células (deduplicados) para el vínculo manual. */
  linkTargets: Array<{ personId: string; displayName: string; celula: string | null }>
  /** PM read-only: oculta los formularios de vínculo manual (sin actions). */
  readOnly?: boolean
  /**
   * Gráfico de franja horaria YA calculado por el server (mismo objeto que
   * `SeguimientoRangeReport` recibe como `hourlyTasks`). Con rango de UN día
   * se muestra acá, entre "Día en línea" y "Focos de hoy"; con varios días el
   * rango lo muestra arriba (el dato es del rango, no de un día).
   */
  hourlyTasks?: InitiativeHourlyTasks | undefined
  /**
   * Máximo tolerable (segundos) para el conteo de pausas del modelo nuevo
   * (rework-baches 2026-09-24): solo cuentan los gaps que aportan exceso
   * (> tolerancia, < 10 min) + baches (>= 10 min). Default = constante de
   * plataforma; la planilla pasa su `max_gap_tolerance_seconds`.
   */
  pauseToleranceSeconds?: number
  /**
   * Shipping (iniciativa "Shipping", la setea el server por `task.title`):
   * por persona solo tareas (conteo), baches y timeline — oculta la columna
   * de promedio y neutraliza el copy de célula. Este archivo no tiene
   * secciones por resultado (found/soft/hard) ni gráficos por resultado:
   * Día en línea, charts de trabajo/baches y bucket se mantienen (son base
   * tiempo, no dependen de resultados). Default false = render idéntico.
   */
  shippingMode?: boolean
  /**
   * Planilla agregada (rework-baches 2026-09-24): el reporte se construye
   * desde filas de planilla (sin identidad RPC), así que el drill-down
   * Supabase (MemberDayDialog) no aplica. Las filas SÍ son clickeables: abren
   * el flujo de justificación de planilla (`BachePersonDialog` con
   * taskId+memberId, el mismo que usa `TaskSheetDetail`), con el gate
   * server-side intacto (PM = read-only). Default false = drill-down
   * Supabase intacto.
   */
  disableDrilldown?: boolean
  /**
   * Título display de la iniciativa para el diálogo de justificación de
   * planilla. Ausente = se muestra el schema recortado.
   */
  initiativeTitle?: string
  /**
   * Encabezado del día YA calculado por el server (TODOS los usuarios del
   * día en la iniciativa, sin filtro de célula — 0 agregación histórica).
   * Ausente = se deriva de `report.ranked` (alcance visto, misma fuente que
   * la tabla, 0 queries nuevas).
   */
  dayHeader?: InitiativeDayHeaderData
}

function shortName(name: string): string {
  return truncateLabel(name)
}

/**
 * Fallback palette for timeline avatars (same set as `TaskSheetDetail`'s
 * `MemberAvatar`): initials always have color when there is no Google photo.
 * `PersonAvatar` is the single avatar system (photo primary, initials
 * fallback) — no new avatar mechanism.
 */
const TIMELINE_AVATAR_PALETTE = [
  "#6366f1",
  "#0ea5e9",
  "#14b8a6",
  "#22c55e",
  "#eab308",
  "#f97316",
  "#ec4899",
  "#8b5cf6",
  "#f43f5e",
  "#3b82f6",
]

/**
 * Ancla del flujo de justificación de planilla en la vista agregada (pura,
 * testeable): la fila del reporte (key = memberId, sin identidad RPC) abre
 * `BachePersonDialog` con taskId+memberId+fecha — el MISMO flujo que usa
 * `TaskSheetDetail` para justificar (getBacheWindowsAction con member).
 */
export function sheetJustifyAnchor(
  schema: string,
  memberKey: string,
  fecha: string,
): { taskId: string; memberId: string; desde: string; hasta: string } {
  return { taskId: schema.trim(), memberId: memberKey, desde: fecha, hasta: fecha }
}

/**
 * Actualizar (sync RPC de la iniciativa seleccionada + revalida): el schema
 * es SIEMPRE concreto y único (?schema= single). Los ids de planilla pura
 * (no-uuid) se saltean: su sync es el worker CSV, no la RPC. Sin nada
 * refrescable no se renderiza.
 */
const REFRESHABLE_SCHEMA_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function RefreshButton({ schema }: { schema: string }) {
  const [pending, startTransition] = useTransition()
  const normalized = schema.trim()
  if (!REFRESHABLE_SCHEMA_RE.test(normalized)) return null
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={pending}
      onClick={() =>
        startTransition(async () => {
          const { refreshSeguimientoAction } = await import("@/app/seguimiento/actions")
          const result = await refreshSeguimientoAction(normalized)
          if (!result.ok) {
            toast.error(result.error)
          } else {
            const failures = result.errors.map((e) => `${e.name ?? e.schemaId}: ${e.error}`)
            if (failures.length > 0) {
              toast.warning(`Sincronizadas ${result.synced} (${result.upserted} nuevas), con errores: ${failures.join(" · ")}`)
            } else {
              toast.success(`Sincronizadas ${result.synced} entregas (${result.upserted} nuevas)`)
            }
          }
          // Sin router.refresh(): la action llama revalidatePath("/seguimiento")
          // y Next 16 re-renderiza la ruta en la MISMA respuesta (RSC payload
          // incluido), así que un refresh extra solo duplicaría el SSR pesado
          // (rows read de Turso) sin cambiar nada de lo ya renderizado.
        })
      }
      className="gap-1.5"
    >
      <RefreshCwIcon className={`size-3.5 ${pending ? "animate-spin" : ""}`} aria-hidden />
      {pending ? "Actualizando…" : "Actualizar"}
    </Button>
  )
}

/**
 * Vínculo manual de UN usuario sin vincular: UN solo combo con buscador
 * adentro (miembros de todas las células) + "Vincular". Persiste
 * rpc_username→personId (server action con auth de supervisor, revalida
 * /seguimiento preservando ?schema= vía router.refresh) — el reporte lo
 * consulta primero y la fila desaparece del bucket.
 */
function LinkUnlinkedForm({
  rpcUsername,
  targets,
}: {
  rpcUsername: string
  targets: Array<{ personId: string; displayName: string; celula: string | null }>
}) {
  const router = useRouter()
  const [personId, setPersonId] = useState("")
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [pending, startTransition] = useTransition()

  function submit() {
    if (!personId) {
      toast.error("Elegí a quién vincular")
      return
    }
    startTransition(async () => {
      const { linkRpcUserAction } = await import("@/app/seguimiento/actions")
      const result = await linkRpcUserAction(rpcUsername, personId)
      if (result.ok) toast.success(`"${rpcUsername}" vinculado`)
      else toast.error(result.error)
      router.refresh()
    })
  }

  if (targets.length === 0) {
    return <p className="text-xs text-muted-foreground">Sin miembros para vincular.</p>
  }

  const normalizedQuery = query.trim().toLowerCase()
  const visibleTargets =
    normalizedQuery === ""
      ? targets
      : targets.filter(
          (target) =>
            target.displayName.toLowerCase().includes(normalizedQuery) ||
            (target.celula ?? "").toLowerCase().includes(normalizedQuery),
        )
  const selected = targets.find((target) => target.personId === personId) ?? null

  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="relative min-w-40 flex-1">
        <button
          type="button"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-label={`Vincular ${rpcUsername} a`}
          onClick={() => setOpen((value) => !value)}
          disabled={pending}
          className="flex h-8 w-full items-center justify-between gap-2 rounded-md border border-input bg-transparent px-3 text-sm shadow-xs transition-colors outline-none hover:bg-muted/40 focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-50"
        >
          <span className="truncate text-muted-foreground">
            {selected ? <span className="text-foreground">{selected.displayName}</span> : "Buscar y vincular…"}
          </span>
          <ChevronDownIcon className="size-4 shrink-0 opacity-60" aria-hidden />
        </button>
        {open ? (
          <>
            <button
              type="button"
              aria-hidden
              tabIndex={-1}
              onClick={() => setOpen(false)}
              className="fixed inset-0 z-10 cursor-default"
            />
            <div
              role="listbox"
              aria-label={`Personas para vincular ${rpcUsername}`}
              className="absolute z-20 mt-1 max-h-56 w-full overflow-auto rounded-xl border border-foreground/10 bg-popover p-1 shadow-lg"
            >
              <Input
                autoFocus
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") setOpen(false)
                }}
                placeholder="Buscar persona…"
                aria-label="Buscar persona"
                className="h-8"
              />
              {visibleTargets.length === 0 ? (
                <p className="px-2 py-2 text-xs text-muted-foreground">Sin resultados</p>
              ) : (
                visibleTargets.map((target) => (
                  <button
                    key={target.personId}
                    type="button"
                    role="option"
                    aria-selected={target.personId === personId}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      setPersonId(target.personId)
                      setOpen(false)
                    }}
                    className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-muted"
                  >
                    <span className="truncate">{target.displayName}</span>
                    {target.celula ? (
                      <span className="shrink-0 text-[11px] text-muted-foreground">{target.celula}</span>
                    ) : null}
                  </button>
                ))
              )}
            </div>
          </>
        ) : null}
      </div>
      <Button type="button" size="sm" disabled={pending || !personId} onClick={submit}>
        {pending ? "Vinculando…" : "Vincular"}
      </Button>
    </div>
  )
}

/**
 * Fila ÚNICA de filtros (server-first, form GET): rango desde/hasta +
 * Actualizar. El filtro por iniciativa vive en las pills (InitiativePills,
 * ?schema= server-driven) y las pills de célula viven DEBAJO de la
 * iniciativa seleccionada (dependientes, server-driven vía ?celula=) — acá
 * no se repiten para no duplicar filas. Rango/célula/iniciativa filtran el
 * reporte. Actualizar revalida la ruta → refresca AMBAS fuentes en el mismo
 * render (botón único).
 */
export function SeguimientoFilters({
  desde,
  hasta,
  schema,
  celula,
  grupo,
  basePath = "/seguimiento",
  readOnly = false,
}: SeguimientoFiltersProps) {
  // Single-select: el hidden viaja con el ?schema= único para que el GET
  // preserve la iniciativa al cambiar el rango.
  const schemaValue = schema.trim()
  return (
    <form method="get" action={basePath} className="flex flex-wrap items-end gap-3">
      <div className="space-y-1.5">
        <Label htmlFor="desde" className="text-xs text-muted-foreground">
          Desde
        </Label>
        <Input type="date" id="desde" name="desde" defaultValue={desde} className="w-40" />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="hasta" className="text-xs text-muted-foreground">
          Hasta
        </Label>
        <Input type="date" id="hasta" name="hasta" defaultValue={hasta} className="w-40" />
      </div>
      {schemaValue ? <input type="hidden" name="schema" value={schemaValue} /> : null}
      {celula ? <input type="hidden" name="celula" value={celula} /> : null}
      {grupo ? <input type="hidden" name="grupo" value={grupo} /> : null}
      <Button type="submit" size="sm">
        Actualizar
      </Button>
      <span className="ml-auto">
        {/* Scoped-only: en vacío no hay iniciativa seleccionada y el refresh
            global (todas) ya no existe — sin selección no hay qué refrescar.
            En readOnly (PM) no hay sync: el botón es solo supervisor. */}
        {schemaValue && !readOnly ? <RefreshButton schema={schemaValue} /> : null}
      </span>
    </form>
  )
}

/**
 * Un gap individual que aporta exceso (> tolerancia, < 10 min), para auditar.
 * Fuente: las timelines YA cargadas del reporte (misma fuente que el donut de
 * baches) — 0 queries nuevas. `seconds` es la duración cruda del gap;
 * `excessSeconds` su APORTE al total del período (el G COMPLETO, vía
 * `excessContributionSeconds`; la tolerancia NO se resta): la fila muestra el
 * aporte, así la suma de las filas cierra con el total del período.
 */
export type ExcessAuditGap = {
  key: string
  memberName: string
  fromIso: string
  toIso: string
  seconds: number
  /** Aporte del gap al total del período (el G completo, en segundos). */
  excessSeconds: number
  justified: boolean
}

/** Gaps de exceso de UN período (mañana/tarde), orden cronológico. */
export type ExcessAuditGroup = {
  period: ExcessPeriod
  /** Suma pre-tope del aporte de sus gaps (Σ G completo de cada cortito). */
  excessSeconds: number
  gaps: ExcessAuditGap[]
}

/**
 * Agrupa los gaps de exceso del día por período (pura, testeable): recorre las
 * timelines YA cargadas del reporte y conserva los gaps que aportan exceso con
 * la MISMA clasificación del donut (`excessContributionSeconds(seconds,
 * tolerance) > 0`, cubiertos por otra iniciativa excluidos). Cada gap lleva su
 * aporte (`excessSeconds`) y el total del período es la suma exacta de los
 * aportes — lo que la fila muestra es lo que el total suma. El período sale de
 * la definición canónica (`excessPeriodOfSecondsOfDay` sobre el inicio en
 * segundos ART); fuera de ambos períodos no aporta y se saltea. Orden fijo
 * mañana → tarde; gaps en orden cronológico.
 *
 * FILTRO DE FILAS CON APORTE 0 (2026-09-24, desplegable limpio): un aporte en
 * segundos > 0 puede redondear a "0 min" en display (`bacheMinutes`, round).
 * Esas filas no aportan nada visible y ensucian el audit, así que se excluyen
 * (`bacheMinutes(excessSeconds) <= 0` → fuera). El total en minutos no cambia
 * (sumaban 0 min), solo la lista queda limpia.
 */
export function excessAuditGroups(
  timelines: Record<string, DayTimeline | null>,
  ranked: ReadonlyArray<{ key: string; stats: { displayName: string } }>,
  toleranceSeconds: number,
): ExcessAuditGroup[] {
  const byPeriod = new Map<ExcessPeriod, ExcessAuditGap[]>()
  for (const member of ranked) {
    const timeline = timelines[member.key]
    if (!timeline) continue
    for (const gap of timeline.gaps) {
      if (!gap || (gap.coveredByInitiative?.length ?? 0) > 0 || gap.coveredBySwitch === true) continue
      const netted = gap.alreadyNetted === true
      // Gate R4.3 (igual que el header y los buckets del server): el tramo
      // sub-10-min de un padre bache no audita exceso. No aplica al remanente
      // intra (`net − M` ya restado, su neto ES el remanente).
      if (!netted && (gap.parentNetSeconds ?? gap.seconds) >= BACHE_MIN_SECONDS) continue
      const contribution = excessContributionSeconds(gap.seconds, netted ? 0 : toleranceSeconds)
      if (contribution <= 0) continue
      if (bacheMinutes(contribution) <= 0) continue
      const startMs = new Date(gap.fromIso).getTime()
      if (!Number.isFinite(startMs)) continue
      const period = excessPeriodOfSecondsOfDay(msToArtDaySeconds(startMs))
      if (!period) continue
      const list = byPeriod.get(period) ?? []
      list.push({
        key: `${member.key}|${gap.fromIso}|${gap.toIso}`,
        memberName: member.stats.displayName,
        fromIso: gap.fromIso,
        toIso: gap.toIso,
        seconds: gap.seconds,
        excessSeconds: contribution,
        justified: gap.justified === true,
      })
      byPeriod.set(period, list)
    }
  }
  const order: ExcessPeriod[] = ["morning", "afternoon"]
  const groups: ExcessAuditGroup[] = []
  for (const period of order) {
    const gaps = byPeriod.get(period)
    if (!gaps || gaps.length === 0) continue
    gaps.sort((a, b) => (a.fromIso < b.fromIso ? -1 : a.fromIso > b.fromIso ? 1 : 0))
    groups.push({
      period,
      excessSeconds: gaps.reduce((sum, gap) => sum + gap.excessSeconds, 0),
      gaps,
    })
  }
  return groups
}

export function SeguimientoReport({
  report,
  hasMovement,
  fecha,
  schema,
  celula,
  ownCelula,
  linkTargets,
  readOnly = false,
  pauseToleranceSeconds = SUPABASE_MAX_GAP_TOLERANCE_SECONDS,
  shippingMode = false,
  disableDrilldown = false,
  initiativeTitle,
  dayHeader,
  hourlyTasks,
}: SeguimientoReportProps) {
  const [drilldownKey, setDrilldownKey] = useState<string | null>(null)
  const drilldownMember = drilldownKey ? report.ranked.find((r) => r.key === drilldownKey) : undefined
  // Justificación de planilla en la vista agregada (disableDrilldown): qué
  // fila abrió el flujo `BachePersonDialog` (mismo que `TaskSheetDetail`:
  // taskId+memberId+fecha). El gate server-side decide canJustify/canVoid
  // (PM = read-only sin cambios de autorización).
  const [sheetDrillKey, setSheetDrillKey] = useState<string | null>(null)
  // Tramo del encabezado (2026-09-25): estado ARRIBA para que los badges de
  // desvío de "Día en línea" reaccionen al MISMO tramo que el toggle del
  // encabezado (el header controlado recibe `period`/`onPeriodChange`).
  const [periodView, setPeriodView] = useState<HeaderPeriodView>("dia")
  const sheetDrillMember = sheetDrillKey ? report.ranked.find((r) => r.key === sheetDrillKey) : undefined
  const sheetAnchor =
    disableDrilldown && sheetDrillMember ? sheetJustifyAnchor(schema, sheetDrillMember.key, fecha) : null
  // Cortitos del exceso para el diálogo de planilla (misma clasificación que
  // el donut y que el `MemberDayDialog`: `groupTimelineGapsByExcessBucket`
  // sobre la timeline YA cargada del reporte, 0 queries nuevas). Sin timeline
  // = mapa vacío = bucket sin desplegable (comportamiento intacto).
  const sheetAuditByBucket = useMemo(() => {
    const timeline = sheetDrillKey ? report.timelines[sheetDrillKey] : null
    if (!timeline) return new Map()
    return groupTimelineGapsByExcessBucket(timeline.gaps, fecha, pauseToleranceSeconds)
  }, [sheetDrillKey, report.timelines, fecha, pauseToleranceSeconds])

  // Footer de cierre del diálogo de planilla (Opción A, 2026-10-09): los
  // términos los calcula el SERVER con el net canónico (`summarizeBacheTotals`,
  // la MISMA fuente que las filas listadas, las stats del reporte y el
  // overview) y viajan en `stats.reconcile` — el cliente no re-computa nada,
  // así el footer cierra con las filas por construcción.
  const sheetDialogReconcile = sheetDrillMember?.stats.reconcile ?? undefined

  const isOwn = celula !== null && celula === ownCelula

  // Orden de display: Shipping (leaderboard global) va de MAYOR a menor
  // tareas; el resto conserva el orden canónico del reporte (atención/peor
  // primero). Solo visual: no toca el reporte ni el encabezado.
  const ranked = useMemo(
    () => (shippingMode ? sortRankedByTasksDesc(report.ranked) : report.ranked),
    [report.ranked, shippingMode],
  )

  // Encabezado de la iniciativa: promedio DEL DÍA EN VISTA (decisión
  // 2026-09, reemplaza las KPI cards por célula y la sección histórica).
  // Con `dayHeader` del server = TODOS los usuarios del día (sin filtro de
  // célula); sin él = alcance visto (misma fuente que la tabla, 0 queries).
  const header = dayHeader ?? computeInitiativeDayHeader(report.ranked.map((r) => r.stats))

  // Encabezado ACTIVO según el tramo elegido: el tramo si tiene datos, si no
  // fallback al Día (el toggle del componente aplica la MISMA regla — el
  // badge nunca compara contra un tramo ausente).
  const activeHeader: InitiativeDayHeaderData =
    periodView === "manana" && header.manana
      ? header.manana
      : periodView === "tarde" && header.tarde
        ? header.tarde
        : header

  const withDeliveries = ranked.filter((r) => !r.sinEntregas)
  // El reporte NO lista a quienes no trabajaron (regla: 1 tarea para
  // mostrarse) pero los CUENTA — señal útil en "Focos de hoy", no lista.
  const zerosCount = report.zeroCount

  const tasksChart = ranked.map((r) => ({ label: shortName(r.stats.displayName), value: r.stats.tareas }))
  // Minutos en tarea (2026-09-16, una sola definición de "trabajo"): verde
  // real de la timeline (`totals.workSeconds`, sin self/idle ni almuerzo),
  // MISMA fuente que "Trabajo vs baches" (antes: promedio×tareas wall, que
  // divergía del verde). Menos trabajo primero. KPIs (tareas/promedio) intactos.
  const workChart = [...report.ranked]
    .map((r) => {
      const tl = report.timelines[r.key]
      return {
        label: shortName(r.stats.displayName),
        value: Math.round(tl?.totals.workSeconds ?? 0),
      }
    })
    .sort((a, b) => a.value - b.value)

  // Stacked "Trabajo vs baches": top 8 con entregas en el orden del ranking
  // (peor-primero), valores en MINUTOS — el tooltip los humaniza. El bache es
  // el CANÓNICO de la capa compartida (`stats.baches`: piso 10 min, huecos
  // cubiertos por otra iniciativa excluidos) — misma fuente que /members/baches
  // (C4/R2), no la suma local de la timeline.
  const stackedMembers = withDeliveries.slice(0, 8)
  const stackedData = stackedMembers.map((m) => {
    const tl = report.timelines[m.key]
    return {
      miembro: truncateLabel(m.stats.displayName, 14),
      trabajo: Math.round((tl?.totals.workSeconds ?? 0) / 60),
      baches: bacheMinutes(m.stats.baches),
    }
  })

  // Donut "Distribución de baches": minutos NETOS por severidad (2026-09-16,
  // Cubiertos fuera (no son descanso). Modelo nuevo de pausas (rework-baches
  // 2026-09-24): los micros bajo la tolerancia NO son pausas — se excluyen
  // (siguen pintados en gris en la barra como contexto visual).
  const gapBuckets: Record<DayTimelineSeverity, number> = { micro: 0, descanso: 0, "descanso-largo": 0 }
  for (const member of report.ranked) {
    const tl = report.timelines[member.key]
    if (!tl) continue
    const gaps = tl.gaps
    for (const gap of gaps) {
      if (!gap || (gap.coveredByInitiative?.length ?? 0) > 0 || gap.coveredBySwitch === true) continue
      if (classifyPieceSeconds(gap.seconds, gap.alreadyNetted === true ? 0 : pauseToleranceSeconds) === "ignored") continue
      const net = Math.max(0, gap.seconds)
      if (net <= 0) continue
      gapBuckets[gap.severity] += net
    }
  }
  const donutSegments = [
    { name: "Pausa corta", value: gapBuckets.micro, color: "color-mix(in srgb, var(--color-green-500) 60%, transparent)" },
    { name: "Descanso", value: gapBuckets.descanso, color: "#f59e0b" },
    { name: "Descanso largo", value: gapBuckets["descanso-largo"], color: "#f97316" },
  ]
    .map((s) => ({ ...s, value: Math.round(s.value / 60) }))
    .filter((s) => s.value > 0)
  const donutData = donutSegments.map(({ name, value }) => ({ name, value }))
  const donutColors = donutSegments.map((s) => s.color)

  // Día en línea: TODAS las filas visibles, sin scroll (decisión 2026-09: la
  // card completa se controla mejor sin acotar). Las filas SIEMPRE son
  // clickeables: con drill-down Supabase abren el MemberDayDialog; en planilla
  // agregada (disableDrilldown) abren el flujo de justificación de planilla
  // (BachePersonDialog con member). El exceso vive SOLO en el modal (decisión
  // 2026-09-24: estaba duplicado en la card y en el diálogo; la card era
  // read-only sin justificar/anular, así que se eliminó de acá — el control
  // con cortitos auditables + justificar/anular vive junto a su timeline en el
  // diálogo, misma fuente y clasificación que el donut, timelines ya cargadas,
  // 0 queries). Los badges de desvío (día o tramo seleccionado, 2026-09-25)
  // viven en la fila del timeline (junto al nombre, dentro del botón — el
  // click y el avatar intactos): derivan del MISMO encabezado del toggle con
  // `classifyDeviation` contra el `activeHeader` del tramo activo, solo
  // visual, sin gates (supervisor y PM ven lo mismo). Shipping oculta el
  // badge de ritmo junto con su columna.
  // La sección agregada por día/iniciativa se eliminó (duplicaba): el control
  // es por usuario, y el justificar/anular vive en su diálogo.
  const timelineList = (
    <div className="space-y-3">
      {ranked.map((member, index) => {
        const timeline = report.timelines[member.key] ?? null
        // `row` = la fila del ranking (mismo nombre que en la tabla Focos):
        // la clasificación usa la firma canónica
        // `classifyDeviation(row.stats, header)`.
        const row = member
        // Desvío vs promedio del DÍA o del TRAMO elegido (2026-09-25): el
        // badge reacciona al toggle del encabezado — mismo `activeHeader`
        // que el encabezado muestra, y el dato del usuario es el del MISMO
        // tramo (stats por miembro por tramo de la timeline YA cargada,
        // 0 queries nuevas). Si el miembro no tiene entrada en el tramo
        // (0 tareas y 0 baches ahí), `userPeriod` es undefined y se cae al
        // fallback: comparar el DÍA del usuario contra el promedio del
        // TRAMO activo (alternativa evaluada y descartada: ocultar los
        // badges — perderían la señal de quién está por debajo del ritmo
        // del tramo solo por no haber arrancado ahí). En "Día" esta llamada
        // es exactamente `classifyDeviation(row.stats, header)` — idéntico
        // a siempre.
        const userPeriod =
          periodView !== "dia"
            ? initiativePeriodUserStatsFromTimeline(report.timelines[member.key] ?? null)[periodView]
            : undefined
        const userStat = userPeriod ?? row.stats
        const deviation = classifyDeviation(userStat, activeHeader)
        // Conteos de macheo de entregas (planilla): hard_match / soft_match /
        // not_found del día, ya agregados en el reporte (0 queries). Plataforma
        // no los trae (ausentes) y la línea se oculta.
        const hasMatchCounts =
          member.stats.hardMatch !== undefined ||
          member.stats.softMatch !== undefined ||
          member.stats.notFound !== undefined
        // Exceso del USUARIO por período: vive SOLO en el modal (decisión
        // 2026-09-24, no duplicar: la card era read-only sin justificar/anular).
        // El diálogo lo monta con `ExcessJustifyList` + `auditByBucket` desde
        // su timeline cargada (misma clasificación que el donut, 0 queries).
        const rowBody = (
          <>
            <p className="mb-2 flex items-center gap-2 text-sm font-medium text-foreground">
              <PersonAvatar
                name={member.stats.displayName}
                picture={member.stats.picture ?? null}
                displayColor={TIMELINE_AVATAR_PALETTE[index % TIMELINE_AVATAR_PALETTE.length]}
                className="size-7 shrink-0 text-[10px]"
              />
              <span className="min-w-0 flex-1 truncate">{member.stats.displayName}</span>
              <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground/60" aria-hidden />
            </p>
            {hasMatchCounts ? (
              <p className="mb-2 text-xs tabular-nums text-muted-foreground">
                Hard match {member.stats.hardMatch ?? 0} · Soft match {member.stats.softMatch ?? 0} · Not found{" "}
                {member.stats.notFound ?? 0}
              </p>
            ) : null}
            {/* Badges de desvío vs el promedio ACTIVO (día o tramo — dentro de
                la fila clickeable: el click y el avatar siguen funcionando;
                null → nada, sin hueco extra por `mt-1` propio). Los tooltips
                muestran el dato clasificado (`userStat`) contra el promedio
                del tramo activo (`activeHeader`), el MISMO que el
                encabezado. */}
            <DeviationBadges
              flags={shippingMode ? { ...deviation, taskTime: null } : deviation}
              details={{
                tasks: `${userStat.tareas} tareas vs ${formatAvgTasksPerUser(activeHeader.avgTareasPorUsuario)} promedio`,
                taskTime: `${formatDuration(userStat.promedio)} por tarea vs ${formatDuration(activeHeader.avgTareaSeconds)} promedio`,
                bache: `${formatBacheMinutes(userStat.baches)} de bache vs ${formatBacheMinutes(activeHeader.avgBacheSeconds)} promedio`,
              }}
            />
            {/* ranked solo trae miembros con >= 1 tarea → timeline garantizada
                (buildDailyReport filtra los ceros; el timeline es null solo sin
                entregas). */}
            {timeline ? (
              <MemberTimeline
                timeline={timeline}
                artDate={fecha}
                compact
                toleranceSeconds={pauseToleranceSeconds}
                justifiedExcessSeconds={member.stats.justifiedExcessSeconds ?? 0}
                canonicalPause={
                  member.stats.reconcile && member.stats.pauseCounts
                    ? {
                        ...member.stats.reconcile,
                        pauseCount: member.stats.pauseCounts.count,
                        excessCount: member.stats.pauseCounts.excessCount,
                        bacheCount: member.stats.pauseCounts.bacheCount,
                      }
                    : undefined
                }
              />
            ) : null}
          </>
        )
        return (
          <div
            key={member.key}
            className="rounded-xl p-3 ring-1 ring-foreground/5 transition-colors hover:bg-foreground/[0.03] hover:ring-foreground/10"
          >
            <button
              type="button"
              onClick={() => (disableDrilldown ? setSheetDrillKey(member.key) : setDrilldownKey(member.key))}
              className="block w-full cursor-pointer text-left"
              aria-label={`Ver detalle de ${member.stats.displayName}`}
            >
              {rowBody}
            </button>
          </div>
        )
      })}
    </div>
  )

  return (
    <div className="space-y-6">
      {/* Aviso sutil de feriado (mismo lenguaje que el banner de vacaciones) */}
      {report.holiday ? (
        <div className="flex items-start gap-3 rounded-xl bg-amber-500/10 p-4 ring-1 ring-amber-500/25">
          <CalendarClockIcon
            className="mt-0.5 size-4 shrink-0 text-amber-600/80 dark:text-amber-400/80"
            aria-hidden
          />
          <div>
            <p className="text-sm font-medium text-foreground">Feriado: {report.holiday.name}</p>
            <p className="mt-0.5 text-sm text-muted-foreground">
              Los baches de este día pueden explicarse por el día no laborable.
            </p>
          </div>
        </div>
      ) : null}

      {!hasMovement ? (
        <>
          <InitiativeDayHeader header={header} period={periodView} onPeriodChange={setPeriodView} />
          <AppleCard>
            <p className="py-6 text-center text-sm text-muted-foreground">
              Sin movimiento para esta iniciativa este día — todavía no hay entregas registradas.
            </p>
          </AppleCard>
        </>
      ) : report.ranked.length === 0 ? (
        <>
          <InitiativeDayHeader header={header} period={periodView} onPeriodChange={setPeriodView} />
          <AppleCard>
            <p className="py-6 text-center text-sm text-muted-foreground">
              {report.zeroCount > 0
                ? "Nadie del equipo entregó todavía este día — el ranking aparece con la primera tarea."
                : isOwn || celula === null
                  ? "Todavía no tenés miembros en tu equipo — agregalos para empezar el seguimiento."
                  : `${celula} todavía no tiene miembros con seguimiento.`}
            </p>
          </AppleCard>
        </>
      ) : (
        <>
          {/* Encabezado de la iniciativa: promedio DEL DÍA EN VISTA (todos
              los usuarios del día cuando el server lo pasa vía `dayHeader`,
              si no el alcance visto) — reemplaza las KPI cards por célula. */}
          <InitiativeDayHeader header={header} period={periodView} onPeriodChange={setPeriodView} />

          {/* Bento (lg): grilla de 3 columnas. La capa visual principal
              ("Día en línea") ocupa TODO el ancho de la primera fila; la zona
              roja ("Focos de hoy") va en su PROPIA fila a todo ancho (con
              muchos miembros la columna de 1/3 se comprimía y se rompía) y
              "Trabajo vs baches" baja a la fila siguiente, también a todo
              ancho; después siguen donut + minutos y tareas. */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            {/* Día en línea: timeline por miembro (verde trabajo + micros bajo
                tolerancia, amarillo exceso, naranja baches ≥10 min), peor-primero,
                TODOS los miembros con ≥1 tarea del día,
                sin scroll (la card completa queda visible). Fila clickeable →
                drill-down completo. */}
            <AppleCard className="flex flex-col overflow-hidden lg:col-span-3">
              <AppleCardHeader>
                <AppleCardTitle>Día en línea</AppleCardTitle>
              </AppleCardHeader>
              {timelineList}
            </AppleCard>

            {/* Tareas por franja horaria (decisión 2026-09): con rango de un
                día vive acá, entre "Día en línea" y "Focos de hoy"; con varios
                días lo muestra el rango arriba (el dato promedia el rango).
                Mismo objeto YA calculado por el server (0 queries nuevas). */}
            {hourlyTasks ? (
              <AppleCard className="flex flex-col overflow-hidden lg:col-span-3">
                <InitiativeHourlyChart hourly={hourlyTasks} celula={celula} hideCelulaBreakdown={shippingMode} />
              </AppleCard>
            ) : null}

            {/* Tabla general (peor → mejor, el orden del reporte) — zona roja
                a TODO ancho en su propia fila, patrón pm-dashboard.
                Presentación amplia (decisión 2026-09-24: la tabla quedó chica —
                filas con más aire y valores más legibles; con muchos miembros
                la columna de 1/3 se comprimía y se rompía, por eso "Trabajo vs
                baches" bajó a la fila siguiente — tokens + dark mode intactos).
                El scroll visible sigue en el MISMO `ScrollArea` acotado por la
                altura fija de la card (no se toca). Los badges de desvío ya
                no viven acá: están en las filas de "Día en línea". */}
            <AppleCard className="flex flex-col overflow-hidden lg:col-span-3 lg:h-[600px]">
              <div className="flex items-center gap-3">
                <span
                  className={cn(
                    "flex size-9 shrink-0 items-center justify-center rounded-lg",
                    zerosCount > 0
                      ? "bg-destructive/10 text-destructive"
                      : "bg-amber-500/10 text-amber-600 dark:text-amber-400",
                  )}
                >
                  <AlertTriangleIcon className="size-4" aria-hidden />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-[15px] font-semibold text-foreground">Focos de hoy</p>
                  <p className="text-xs leading-snug text-muted-foreground">
                    {shippingMode
                      ? "Todos los usuarios, de mayor a menor tareas completas — tocá un nombre para ver sus tareas."
                      : "Ordenada por atención necesaria — tocá un nombre para ver sus tareas."}
                  </p>
                </div>
                <Badge
                  variant={zerosCount > 0 ? "destructive" : "outline"}
                  className={cn("shrink-0 tabular-nums", zerosCount === 0 && "text-amber-600 dark:text-amber-400")}
                >
                  {report.ranked.length}
                </Badge>
              </div>
              <ScrollArea className="min-h-0 max-h-full flex-1 [&>[data-slot=scroll-area-viewport]]:pb-1">
                <div className="overflow-x-auto pr-4">
                  <table className="w-full text-[15px] leading-relaxed">
                <thead>
                  <tr className="text-left text-xs text-muted-foreground">
                    <th className="py-2 pr-3 font-medium">Miembro</th>
                    <th className="py-2 pr-3 text-right font-medium">Tareas</th>
                    {/* Shipping: por persona solo tareas, baches y timeline */}
                    {shippingMode ? null : (
                      <th className="py-2 pr-3 text-right font-medium">Prom.</th>
                    )}
                    <th className="hidden py-2 pr-3 text-right font-medium md:table-cell">Bache</th>
                    <th className="hidden py-2 pr-3 text-right font-medium md:table-cell">Total del día</th>
                    <th className="hidden py-2 pr-3 text-right font-medium sm:table-cell">Última entrega</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-foreground/5">
                  {ranked.map((row) => {
                    const flags = memberFlags(row.stats)
                    const needsAttention = flags.length > 0
                    return (
                      <tr key={row.key}>
                        <td className="py-3.5 pr-3">
                          <button
                            type="button"
                            onClick={() => (disableDrilldown ? setSheetDrillKey(row.key) : setDrilldownKey(row.key))}
                            className="cursor-pointer text-left font-medium text-foreground underline-offset-4 hover:underline"
                          >
                            {row.stats.displayName}
                          </button>
                        </td>
                        <td className="py-3.5 pr-3 text-right font-medium tabular-nums text-foreground">{row.stats.tareas}</td>
                        {shippingMode ? null : (
                          <td
                            className={cn(
                              "py-3.5 pr-3 text-right tabular-nums",
                              needsAttention ? "font-semibold text-destructive" : "font-medium text-foreground",
                            )}
                          >
                            {formatDuration(row.stats.promedio)}
                          </td>
                        )}
                        <td
                          className={cn(
                            "hidden py-3.5 pr-3 text-right tabular-nums md:table-cell",
                            needsAttention ? "font-semibold text-destructive" : "font-medium text-foreground",
                          )}
                        >
                          {formatBacheMinutes(row.stats.baches)}
                        </td>
                        <td className="hidden py-3.5 pr-3 text-right font-medium tabular-nums md:table-cell text-foreground">
                          {formatBacheMinutes(row.stats.dayTotalSeconds ?? row.stats.baches)}
                        </td>
                        <td className="hidden py-3.5 pr-3 text-right font-medium tabular-nums text-muted-foreground sm:table-cell">
                          {formatArgTime(row.stats.ultima)}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
                </div>
              </ScrollArea>
            </AppleCard>

            {/* Gráficos estilo PM (mono-rounded-*): "Trabajo vs baches" en su
                propia fila a todo ancho (antes compartía fila con Focos y la
                comprimía), después donut de baches 1 col + barras
                horizontales 2 col (Minutos en tarea) y Tareas a todo ancho. */}
            <AppleCard className="lg:col-span-3">
              <AppleCardHeader>
                <div>
                  <AppleCardTitle>Trabajo vs baches</AppleCardTitle>
                  <AppleCardDescription>
                    Verde trabajo · rojo baches — los primeros necesitan atención.
                  </AppleCardDescription>
                </div>
              </AppleCardHeader>
              {stackedData.length === 0 ? (
                <p className="py-6 text-center text-sm text-muted-foreground">
                  Sin entregas todavía — el gráfico aparece con el primer trabajo.
                </p>
              ) : (
                <MonoRoundedStackedBarChart
                  data={stackedData}
                  xKey="miembro"
                  series={[
                    { key: "trabajo", label: "Trabajo" },
                    { key: "baches", label: "Baches" },
                  ]}
                  colors={[PM_SEMANTIC.onTime, PM_SEMANTIC.late]}
                  height={Math.max(220, stackedData.length * 42)}
                  formatTooltipValue={(value) => formatBacheMinutes(Number(value) * 60)}
                />
              )}
            </AppleCard>
            <AppleCard className="flex flex-col">
              <AppleCardHeader>
                <div>
                  <AppleCardTitle>Distribución de baches</AppleCardTitle>
                  <AppleCardDescription>
                    Pausas cortas, descansos y descansos largos del día, en minutos (los cambios de iniciativa no cuentan).
                  </AppleCardDescription>
                </div>
              </AppleCardHeader>
              <div className="flex flex-1 items-center justify-center">
                {donutData.length === 0 ? (
                  <p className="py-6 text-center text-sm text-muted-foreground">Sin baches hoy — día compacto.</p>
                ) : (
                  <MonoRoundedDonutChart
                    data={donutData}
                    colors={donutColors}
                    height={240}
                    formatTooltipValue={(value) => formatBacheMinutes(Number(value) * 60)}
                  />
                )}
              </div>
            </AppleCard>
            <AppleCard className="lg:col-span-2">
              <AppleCardHeader>
                <div>
                  <AppleCardTitle>Minutos en tarea por miembro</AppleCardTitle>
                  <AppleCardDescription>
                    Tiempo total en tarea, de menor a mayor — los primeros necesitan atención.
                  </AppleCardDescription>
                </div>
              </AppleCardHeader>
              {workChart.length === 0 ? (
                <p className="py-6 text-center text-sm text-muted-foreground">
                  Sin entregas todavía — el tiempo en tarea aparece con el primer trabajo.
                </p>
              ) : (
                <MonoRoundedBarChart
                  data={workChart}
                  layout="horizontal"
                  pointColors={[PM_SEMANTIC.late]}
                  height={Math.max(180, workChart.length * 40)}
                  seriesName="Tiempo en tarea"
                  formatTooltipValue={(value) => formatDuration(Number(value))}
                />
              )}
            </AppleCard>
            <AppleCard className="lg:col-span-3">
              <AppleCardHeader>
                <div>
                  <AppleCardTitle>Tareas por miembro</AppleCardTitle>
                  <AppleCardDescription>Menos tareas primero — el foco destacado necesita atención.</AppleCardDescription>
                </div>
              </AppleCardHeader>
              <MonoRoundedBarChart
                data={tasksChart}
                layout="horizontal"
                pointColors={[PM_SEMANTIC.late]}
                height={Math.max(180, tasksChart.length * 40)}
                seriesName="Tareas"
              />
            </AppleCard>
          </div>
        </>
      )}

      {/* Bucket sin vincular: colapsable cerrado por defecto (<details>
          nativo, server-friendly). Cada fila trae su vínculo manual (select
          de la célula actual + Vincular); al vincular cuenta en el reporte y
          sale del bucket — en cero la card desaparece. */}
      {report.unlinked.length > 0 ? (
        <AppleCard>
          <details className="group">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2">
              <AppleCardTitle>
                Sin vincular: {report.unlinked.length}
              </AppleCardTitle>
              <ChevronDownIcon
                className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
                aria-hidden
              />
            </summary>
            <p className="mt-1 text-xs text-muted-foreground">
              {readOnly
                ? "Entregaron pero no están vinculados a nadie — pedile al supervisor que los vincule."
                : "Entregaron pero no están vinculados a nadie — vinculalos a tu célula o avisale a tu PM."}
            </p>
            <ul className="mt-2 divide-y divide-foreground/5">
              {report.unlinked.map((entry) => (
                <li key={entry.rpcUsername} className="space-y-2 py-3">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-foreground">
                        {entry.rpcFullName ?? entry.rpcUsername}
                      </p>
                      <p className="truncate font-mono text-xs text-muted-foreground">{entry.rpcUsername}</p>
                    </div>
                    <span className="shrink-0 text-sm tabular-nums text-muted-foreground">
                      {entry.stats.tareas} tarea{entry.stats.tareas === 1 ? "" : "s"}
                    </span>
                  </div>
                  {readOnly ? null : (
                    <LinkUnlinkedForm rpcUsername={entry.rpcUsername} targets={linkTargets} />
                  )}
                </li>
              ))}
            </ul>
          </details>
        </AppleCard>
      ) : null}

      <MemberDayDialog
        key={`${fecha}|${schema}|${celula ?? "propio"}|${drilldownKey ?? "none"}`}
        open={drilldownKey !== null && !disableDrilldown}
        onOpenChange={(open) => {
          if (!open) setDrilldownKey(null)
        }}
        memberName={drilldownMember?.stats.displayName ?? ""}
        artDate={fecha}
        schemaId={schema}
        memberId={drilldownMember?.stats.memberId ?? ""}
        personId={drilldownMember?.stats.personId ?? null}
        readOnly={readOnly}
        toleranceSeconds={pauseToleranceSeconds}
      />
      {/* Justificación de planilla en la vista agregada: el MISMO
          BachePersonDialog que TaskSheetDetail (taskId+memberId+fecha, vía
          getBacheWindowsAction). El server resuelve canJustify/canVoid por
          viewer — la PM queda read-only sin gate extra. Los cortitos del
          exceso salen de la timeline ya cargada del reporte (0 queries). */}
      {disableDrilldown ? (
        <BachePersonDialog
          key={`sheet|${fecha}|${schema}|${sheetDrillKey ?? "none"}`}
          open={sheetAnchor !== null}
          onOpenChange={(open) => {
            if (!open) setSheetDrillKey(null)
          }}
          personName={sheetDrillMember?.stats.displayName ?? ""}
          initiativeTitle={initiativeTitle ?? schema.slice(0, 8)}
          taskId={sheetAnchor?.taskId ?? ""}
          memberId={sheetAnchor?.memberId ?? ""}
          desde={sheetAnchor?.desde ?? ""}
          hasta={sheetAnchor?.hasta ?? ""}
          auditByBucket={sheetAuditByBucket}
          reconcile={sheetDialogReconcile}
        />
      ) : null}
    </div>
  )
}

export type SeguimientoRangeReportProps = {
  range: SupervisorRangeReport
  /** true = la iniciativa seleccionada tuvo entregas en el rango (scoped, no global). */
  hasMovement: boolean
  /** Filtro concreto (UN solo valor): reporte y diálogo van scoped. */
  schema: string
  /** Célula seleccionada (null = roster propio, sin célula). */
  celula: string | null
  /** Célula del supervisor (null = sin célula / vista PM). */
  ownCelula: string | null
  /** Miembros de TODAS las células (deduplicados) para el vínculo manual. */
  linkTargets: Array<{ personId: string; displayName: string; celula: string | null }>
  /** PM read-only: oculta los formularios de vínculo manual (sin actions). */
  readOnly?: boolean
  /** Máximo tolerable (segundos) para el conteo de pausas del modelo nuevo. */
  pauseToleranceSeconds?: number
  /** Shipping: lo setea el server por `task.title` (ver SeguimientoReportProps). */
  shippingMode?: boolean
  /** Planilla agregada: sin diálogo Supabase; las filas abren la justificación de planilla. */
  disableDrilldown?: boolean
  /** Título display de la iniciativa para el diálogo de justificación de planilla. */
  initiativeTitle?: string
  /**
   * Encabezados del día YA calculados por el server (YYYY-MM-DD →
   * TODOS los usuarios del día, sin filtro de célula). Por día ausente se
   * deriva del reporte visto (0 queries nuevas).
   */
  dayHeaders?: Record<string, InitiativeDayHeaderData>
  /**
   * Gráfico por franja GLOBAL ya calculado por el server (todas las células),
   * para la vista de planilla acotada a una célula: el detalle scoped solo trae
   * la célula vista, así que el caller pasa el `hourlyTasks` del pliegue global
   * (mismo fetch del header). Ausente = se usa `range.hourlyTasks`.
   */
  hourlyTasks?: InitiativeHourlyTasks | undefined
}

/**
 * Reporte de RANGO: UNA sección diaria por día con movimiento, reutilizando
 * SeguimientoReport (encabezado del día, timelines, gráficos y bucket sin
 * vincular por día, con su drill-down). Sin tabla agregada ni timeline
 * mergeada.
 */
export function SeguimientoRangeReport({
  range,
  hasMovement,
  schema,
  celula,
  ownCelula,
  linkTargets,
  readOnly = false,
  pauseToleranceSeconds,
  shippingMode = false,
  disableDrilldown = false,
  initiativeTitle,
  dayHeaders,
  hourlyTasks,
}: SeguimientoRangeReportProps) {
  if (!hasMovement || range.days.length === 0) {
    return (
      <div className="space-y-4">
        <InitiativeDayHeader
          header={computeInitiativeDayHeader([])}
        />
        <AppleCard>
          <p className="py-6 text-center text-sm text-muted-foreground">
            Sin movimiento para esta selección en este rango — todavía no hay entregas registradas.
          </p>
        </AppleCard>
      </div>
    )
  }

  const hourlyChart = hourlyTasks ?? range.hourlyTasks

  return (
    <div className="space-y-6">
      {/* Gráfico por franja horaria (decisión 2026-09): con rango de UN día lo
          muestra el día, entre "Día en línea" y "Focos de hoy"; con varios
          días va acá arriba (el dato promedia el rango, no un día). Eje Y
          FIJO (yMax de todos los scopes) para comparar sin re-escalar; el
          dato viene YA calculado por el server (0 queries nuevas). Aparece
          igual en /seguimiento y /pm/seguimiento (paridad PM/supervisor). */}
      {hourlyChart && range.days.length > 1 ? (
        <AppleCard>
          <InitiativeHourlyChart hourly={hourlyChart} celula={celula} hideCelulaBreakdown={shippingMode} />
        </AppleCard>
      ) : null}
      {/* Un día por sección, reutilizando la vista diaria completa
          (encabezado del día, Día en línea, Focos, gráficos, bucket sin
          vincular con su vínculo y drill-down del día). */}
      {range.days.map((day) => (
        <section key={day.artDate} aria-label={formatLongDate(day.artDate)} className="space-y-4">
          <p className="text-sm font-semibold text-foreground first-letter:uppercase">
            {formatLongDate(day.artDate)}
          </p>
          <SeguimientoReport
            report={day}
            hasMovement
            fecha={day.artDate}
            schema={schema}
            celula={celula}
            ownCelula={ownCelula}
            linkTargets={linkTargets}
            readOnly={readOnly}
            {...(pauseToleranceSeconds !== undefined ? { pauseToleranceSeconds } : null)}
            shippingMode={shippingMode}
            disableDrilldown={disableDrilldown}
            {...(initiativeTitle !== undefined ? { initiativeTitle } : null)}
            {...(dayHeaders?.[day.artDate] !== undefined ? { dayHeader: dayHeaders[day.artDate] } : null)}
            {...(range.days.length === 1 && hourlyChart ? { hourlyTasks: hourlyChart } : null)}
          />
        </section>
      ))}
    </div>
  )
}
