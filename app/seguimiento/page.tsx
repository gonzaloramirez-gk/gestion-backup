import type { Metadata } from "next"
import { redirect } from "next/navigation"
import { Suspense } from "react"
import { CheckSquareIcon, ChevronDownIcon } from "lucide-react"

import { PageHeader } from "@/components/layout/page-header"
import {
  SeguimientoFilters,
  SeguimientoRangeReport,
} from "@/components/feature/seguimiento/seguimiento-view"
import { type InitiativePillGroup, type PillEntry } from "@/components/feature/seguimiento/initiative-pills"
import { InitiativeMultiFilter } from "@/components/feature/seguimiento/initiative-multifilter"
import { CelulaTabs } from "@/components/feature/seguimiento/celula-tabs"
import { InitiativeActions } from "@/components/feature/seguimiento/initiative-actions"
import {
  RegisterInitiativeForm,
  SupabaseInitiativeRow,
} from "@/components/feature/seguimiento/supabase-initiative-row"
import { TaskForm } from "@/components/feature/task-form"
import { TaskItem } from "@/components/feature/task-item"
import { SyncWatcher } from "@/components/feature/sync-watcher"
import { TaskSheetDetail } from "@/components/feature/task-sheet-detail"
import { BachesInitiativeMetrics } from "@/components/feature/baches/initiative-metrics"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { AppleCard, AppleCardTitle } from "@/components/feature/card"
import { Skeleton } from "@/components/ui/skeleton"
import { requireAuth } from "@/lib/auth-guard"
import { getUserById, listUsersByRole } from "@/lib/db/repos/users"
import { getSeguimientoPrefs } from "@/lib/db/repos/seguimiento-prefs"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members"
import { getInitiativeToleranceSeconds, listDeliveriesByRange, listInitiatives } from "@/lib/db/repos/initiatives"
import type { InitiativeDeliveryRow } from "@/lib/db/schema"
import { listCelulas } from "@/lib/db/repos/people"
import { getTaskElapsedSummary, listTaskSheetMembers } from "@/lib/db/repos/task-sheets"
import { getAllTasks, getArchivedTasks } from "@/lib/services/tasks"
import { getTaskGoalView, getTaskGoals, getTaskSheetView, isShippingTask, scopedSheetRangeDates } from "@/lib/services/task-sheets"
import { getSheetRangeReport } from "@/lib/services/sheet-range-report"
import { getBachesInitiativeMetrics, initiativeMetricsTaskId } from "@/lib/services/baches-metrics"
import { getDataVersion } from "@/lib/db/repos/tasks"
import { resolveDateRange } from "@/lib/domain/date"
import { buildSeguimientoCelulaHref, dedupeDeliveries, mergeInitiativeNames, normalizeInitiativeName } from "@/lib/domain/seguimiento"
import type { Task } from "@/lib/domain"
import {
  getCelulaRangeReport,
  getSupervisorRangeReport,
  preloadRpcMatches,
  type CelulaReportPreload,
  type RpcMatch,
} from "@/lib/services/seguimiento"

export const metadata: Metadata = {
  title: "Seguimiento",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

type Props = {
  searchParams: Promise<{ desde?: string; hasta?: string; fecha?: string; schema?: string; celula?: string }>
}

/** Option shape the task form consumes (id + name only). */
type MemberOption = { id: string; name: string }

/**
 * Una entrada de la lista única: Sheets (TaskItem) o Supabase (fila
 * gemela). Mismo nombre normalizado en ambas → UNA entrada Sheets con el
 * schemaId Supabase capturado (una sola pill, sin duplicados como M6).
 */
type UnifiedEntry =
  | {
      kind: "sheets"
      key: string
      name: string
      sortMs: number
      task: Task
      /** schema_id Supabase del mismo nombre (null = solo Sheets). */
      schemaId: string | null
    }
  | {
      kind: "supabase"
      key: string
      name: string
      sortMs: number
      schemaId: string
      href: string
      tareasHoy: number
      ultimaIso: string | null
      context: string | null
      /** Máximo tolerable de la iniciativa (085) para la fila de gestión. */
      maxGapToleranceSeconds: number
    }

/** ms para ordenar (updatedAt/start): ISO o fecha YYYY-MM-DD; inválido → 0. */
function sortMsOf(value: string | null | undefined): number {
  if (!value) return 0
  const ms = new Date(value.length === 10 ? `${value}T00:00:00` : value).getTime()
  return Number.isFinite(ms) ? ms : 0
}

function ReportSkeleton() {
  return (
    <div className="space-y-4" role="status" aria-label="Cargando reporte">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-28 rounded-3xl" />
        ))}
      </div>
      <Skeleton className="h-96 rounded-3xl" />
    </div>
  )
}

function SheetDetailSkeleton() {
  return (
    <div className="space-y-4" role="status" aria-label="Cargando detalle de planilla">
      <Skeleton className="h-16 rounded-3xl" />
      <Skeleton className="h-96 rounded-3xl" />
    </div>
  )
}

function CelulaTabsSkeleton() {
  return (
    <div className="rounded-2xl border border-foreground/10 bg-card p-3" role="status" aria-label="Cargando células">
      <Skeleton className="mb-1.5 h-3 w-16 rounded-full" />
      <div className="flex flex-wrap gap-1.5" aria-hidden>
        <Skeleton className="h-7 w-24 rounded-full" />
        <Skeleton className="h-7 w-20 rounded-full" />
        <Skeleton className="h-7 w-28 rounded-full" />
      </div>
    </div>
  )
}

function ChromeSkeleton() {
  return <Skeleton className="h-10 rounded-2xl" role="status" aria-label="Cargando acciones" />
}

function SupabaseRowSkeleton() {
  return <Skeleton className="h-16 rounded-2xl" role="status" aria-label="Cargando iniciativa" />
}

/**
 * Scoped liviano de la iniciativa activa (UNA query de rango + filtro en
 * memoria + UN preload de matches): lo crea el parent como PROMESA sin
 * await y lo resuelven los hijos en streaming adentro de <Suspense>
 * (ReportSection, SupabaseRowSection, DependentCelulasSection). El parent
 * nunca lo espera: pills/filtros pintan primero y el reporte llega después
 * (fetch once, pass down vía promesa — mismo patrón que la doc de Next
 * "fetching-data #with-suspense": el await vive junto al dato, no arriba).
 */
type SeguimientoScopedData = {
  rangeDeliveries: InitiativeDeliveryRow[]
  scopedDeliveries: InitiativeDeliveryRow[]
  matches: Map<string, RpcMatch>
  detailTareas: number
  detailUltimaIso: string | null
  hasMovement: boolean
}

const EMPTY_SCOPED_DATA: SeguimientoScopedData = {
  rangeDeliveries: [],
  scopedDeliveries: [],
  matches: new Map(),
  detailTareas: 0,
  detailUltimaIso: null,
  hasMovement: false,
}

function createScopedDataPromise(
  active: UnifiedEntry | undefined,
  showEmpty: boolean,
  desde: string,
  hasta: string,
): Promise<SeguimientoScopedData> {
  if (!active || showEmpty) return Promise.resolve(EMPTY_SCOPED_DATA)
  return (async (): Promise<SeguimientoScopedData> => {
    // UNA query de rango + filtro en memoria a la iniciativa seleccionada
    // (mismo costo que siempre: el reporte y las células dependientes
    // reutilizan estas promesas, sin re-fetch).
    const rangeDeliveries = await listDeliveriesByRange(desde, hasta)
    const scopedDeliveries = active.schemaId ? rangeDeliveries.filter((d) => d.schema_id === active.schemaId) : []
    const uniq = dedupeDeliveries(scopedDeliveries)
    let detailUltimaIso: string | null = null
    for (const row of uniq) {
      if (!detailUltimaIso || row.submitted_at > detailUltimaIso) detailUltimaIso = row.submitted_at
    }
    const matches = await preloadRpcMatches(
      scopedDeliveries.map((d) => ({ rpcUsername: d.rpc_username, rpcFullName: d.rpc_full_name })),
    )
    return {
      rangeDeliveries,
      scopedDeliveries,
      matches,
      detailTareas: uniq.length,
      detailUltimaIso,
      hasMovement: scopedDeliveries.length > 0,
    }
  })()
}

/**
 * Reporte de rango en streaming: pills/filtros/células pintan primero y el
 * reporte (agregado del rango + un día por sección) llega después vía
 * Suspense. Recibe roster + scopedData (promesa creada por el parent SIN
 * await): el await vive acá, junto al dato — el parent nunca bloquea el
 * primer paint por este fetch.
 */
async function ReportSection({
  celula,
  desde,
  hasta,
  reportSchema,
  userId,
  ownCelula,
  linkTargets,
  roster,
  scopedData,
  shippingMode = false,
  supabaseToleranceSeconds,
}: {
  celula: string | null
  desde: string
  hasta: string
  /** schema_id de la iniciativa seleccionada (scope Supabase del reporte). */
  reportSchema: string
  userId: string
  ownCelula: string | null
  linkTargets: Array<{ personId: string; displayName: string; celula: string | null }>
  roster: Awaited<ReturnType<typeof listMembersGlobalWithPerson>>
  scopedData: Promise<SeguimientoScopedData>
  shippingMode?: boolean
  /**
   * Máximo tolerable de la iniciativa de plataforma vista (085): el parent
   * lo resuelve UNA vez por reporte y los días lo reutilizan (0 queries por
   * día). Ausente = constante legacy.
   */
  supabaseToleranceSeconds?: number
}) {
  const scoped = await scopedData
  const preload: CelulaReportPreload = {
    roster,
    deliveries: scoped.scopedDeliveries,
    matches: scoped.matches,
    rangeDeliveries: scoped.rangeDeliveries,
    ...(supabaseToleranceSeconds !== undefined ? { supabaseToleranceSeconds } : null),
  }
  const range = celula
    ? await getCelulaRangeReport(celula, desde, hasta, reportSchema, preload)
    : await getSupervisorRangeReport(userId, desde, hasta, reportSchema, preload)
  return (
    <SeguimientoRangeReport
      range={range}
      hasMovement={scoped.hasMovement}
      schema={reportSchema}
      celula={celula}
      ownCelula={ownCelula}
      linkTargets={linkTargets}
      shippingMode={shippingMode}
    />
  )
}

/**
 * Detalle Sheets en streaming: rango chico (≤7 días) scoped a desde/hasta +
 * célula (`listSheetRowsByMembers` + `listStatsByDates` en vez de histórico
 * completo); rango grande = path viejo unscoped (cambio de célula 100%
 * client-side). Solo deja de bloquear pills/filtros y reporte. Solo se monta
 * con pill Sheets (las selecciones Supabase nunca pagan este fetch).
 */
async function SheetDetailSection({
  userId,
  taskId,
  celula,
  desde,
  hasta,
  viewerCelula,
  isShipping = false,
  withAggregatedReport = false,
}: {
  userId: string
  taskId: string
  celula: string | null
  desde: string
  hasta: string
  viewerCelula: string | null
  isShipping?: boolean
  /**
   * Paridad planilla/plataforma (rework-baches 2026-09-24): las planillas
   * puras (sin scope Supabase) montan el MISMO `SeguimientoRangeReport` que
   * plataforma, construido desde este MISMO fetch (filas/cobertura/busy que
   * `getTaskSheetView` ya trae) + justificaciones/holidays del rango — sin
   * fetch paralelo que rompa el streaming. Las mergeadas lo omiten (su vista
   * agregada ya es el reporte Supabase scoped).
   */
  withAggregatedReport?: boolean
}) {
  const viewer = { id: userId, role: "supervisor" as const }
  // Rango chico (≤7 días) scoped a desde/hasta + célula; rango
  // grande/invertido → null = path viejo unscoped. Una sola fuente de verdad
  // (scopedSheetRangeDates, mismo helper que el writer): no duplicar el loop.
  // Shipping: mismo rango scoped pero con roster global (globalRoster): los
  // stats siguen acotados al rango y solo se levanta la restricción de roster
  // propio del supervisor.
  const useScoped = scopedSheetRangeDates(desde, hasta) !== null
  const [sheetDetail, taskGoals] = await Promise.all([
    useScoped
      ? getTaskSheetView(viewer, taskId, celula, { desde, hasta, ...(isShipping ? { globalRoster: true } : {}) })
      : getTaskSheetView(viewer, taskId, null, { unscoped: true }),
    getTaskGoals(userId),
  ])  // Goals SOLO de la task activa, en paralelo (Promise.all, no serial). Cada
  // getTaskGoalView re-queryea links+roster de la MISMA task: con pocas goals
  // es barato; si crece, mover a Suspense secundario (TODO). Ya vive dentro
  // del Suspense del detalle: nunca bloquea pills/filtros/células/reporte.
  // TODO(heal-writes): getTaskSheetView puede recomputar stats viejos
  // (recomputeTaskSheetDates) antes de servir; si el detalle tarda, mover el
  // saneado a background y servir lo persistido primero.
  const views = await Promise.all(
    taskGoals.filter((g) => g.taskId === taskId).map((g) => getTaskGoalView(g)),
  )
  const activeGoalViews = views.filter((v) => v.goal.status === "active")
  const archivedGoalViews = views
    .filter((v) => v.goal.status === "archived" && v.goal.endDate)
    .sort((a, b) => (b.goal.endDate ?? "").localeCompare(a.goal.endDate ?? ""))
  // Vista agregada de planilla (KPIs + Día en línea + Focos): mismo componente
  // y misma capa canónica que plataforma. Solo con movimiento (sin días, el
  // detalle de abajo ya muestra sus vacíos).
  const sheetRange = withAggregatedReport ? await getSheetRangeReport({ detail: sheetDetail, desde, hasta }) : null
  const sheetRangeWithMovement = sheetRange && sheetRange.days.length > 0 ? sheetRange : null
  return (
    <>
      {sheetRangeWithMovement ? (
        <SeguimientoRangeReport
          range={sheetRangeWithMovement}
          hasMovement
          schema={taskId}
          celula={celula}
          ownCelula={viewerCelula}
          linkTargets={[]}
          pauseToleranceSeconds={sheetDetail.task.maxGapToleranceSeconds}
          shippingMode={isShipping}
          disableDrilldown
          initiativeTitle={sheetDetail.task.title}
        />
      ) : null}
      <TaskSheetDetail
        key={`${taskId}|${desde}|${hasta}`}
        task={sheetDetail.task}
        members={sheetDetail.members}
        stats={sheetDetail.stats}
        elapsed={sheetDetail.elapsed}
        gaps={sheetDetail.gaps}
        gapDetails={sheetDetail.gapDetails}
        intensity={sheetDetail.intensity}
        goalViews={activeGoalViews}
        archivedGoalViews={archivedGoalViews}
        defaultCelula={celula}
        desde={desde}
        hasta={hasta}
        celula={celula}
        hideOwnFilters
        subtitle={`Seguimiento ${desde === hasta ? `del ${desde}` : `${desde} → ${hasta}`} · ${celula ?? "sin célula"}`}
        viewerCelula={viewerCelula}
        pauseTotals={sheetDetail.pauseTotals}
      />
    </>
  )
}

type SheetLinks = Awaited<ReturnType<typeof listTaskSheetMembers>>

/**
 * Células DEPENDIENTES en streaming (debajo de las pills, nunca fila
 * global): propia primero + células con movimiento en la iniciativa en el
 * rango. Resuelve sheetLinks/scopedData (promesas del parent, SIN await
 * arriba) acá adentro y renderiza <CelulaTabs> (client con pending
 * instantáneo). Mientras resuelve, las pills ya pintaron + el fallback
 * CelulaTabsSkeleton ocupa la zona: nunca stuck silencioso.
 */
async function DependentCelulasSection({
  basePath,
  celulas,
  ownCelula,
  celula,
  globalMembers,
  sheetsPure,
  sheetLinks,
  scopedData,
  desde,
  hasta,
  schemaParam,
  activeFallback,
}: {
  basePath: string
  celulas: string[]
  ownCelula: string | null
  celula: string | null
  globalMembers: Awaited<ReturnType<typeof listMembersGlobalWithPerson>>
  /** true = Sheets pura (movimiento = miembros vinculados a la planilla). */
  sheetsPure: boolean
  /** Links de planilla (solo de la Sheets seleccionada). */
  sheetLinks: Promise<SheetLinks>
  scopedData: Promise<SeguimientoScopedData>
  desde: string
  hasta: string
  schemaParam: string
  activeFallback: string
}) {
  let dependentCelulas: string[] = []
  if (sheetsPure) {
    // Vinculados de la planilla seleccionada.
    const linked = await sheetLinks
    const withMovement = new Set<string>()
    for (const link of linked) {
      const owner = globalMembers.find((m) => m.id === link.memberId)
      if (owner?.celula) withMovement.add(owner.celula)
    }
    const rest = [...withMovement].filter((c) => c !== ownCelula).sort((a, b) => a.localeCompare(b, "es"))
    dependentCelulas = ownCelula ? [ownCelula, ...rest] : rest
    if (dependentCelulas.length === 0) dependentCelulas = celulas
  } else {
    // Supabase o mergeada: movimiento = entregas scoped del rango matcheadas
    // a personas del roster global (mismo matching que el reporte; se
    // reutiliza scopedData, sin segunda query ni segundo preload).
    const scoped = await scopedData
    const matchedPersonIds = new Set<string>()
    for (const match of scoped.matches.values()) {
      if (match.status === "matched") matchedPersonIds.add(match.personId)
    }
    const withMovement = new Set<string>()
    for (const member of globalMembers) {
      if (member.personId && matchedPersonIds.has(member.personId) && member.celula) {
        withMovement.add(member.celula)
      }
    }
    const rest = [...withMovement].filter((c) => c !== ownCelula).sort((a, b) => a.localeCompare(b, "es"))
    dependentCelulas = ownCelula ? [ownCelula, ...rest] : rest
    if (dependentCelulas.length === 0) dependentCelulas = celulas
  }
  if (dependentCelulas.length === 0) return null
  return (
    <CelulaTabs
      entries={dependentCelulas.map((c) => ({
        cell: c,
        href: buildSeguimientoCelulaHref(basePath, { desde, hasta, schemaParam, activeFallback, celula: c }),
      }))}
      active={celula}
      ownCelula={ownCelula}
    />
  )
}

/**
 * Barra/acciones de la planilla activa en streaming: links + options
 * (own ∪ linked) + elapsed se resuelven acá (promesa del parent, SIN await
 * arriba). Sin planilla → TaskItem bare con elapsed; con planilla →
 * InitiativeActions. En pill Supabase no se monta (cero fetch extra).
 */
async function ActiveSheetChrome({
  task,
  sheetLinks,
  allMemberOptions,
  memberByNameId,
}: {
  task: Task
  sheetLinks: Promise<SheetLinks>
  allMemberOptions: MemberOption[]
  memberByNameId: Map<string, MemberOption>
}) {
  const links = await sheetLinks
  // Edit form options: own members ∪ already-linked (cross-celula links
  // stay visible/editable; supervisors may only ADD their own people).
  const options = new Map(allMemberOptions.map((o) => [o.id, o]))
  for (const link of links) {
    const linked = memberByNameId.get(link.memberId)
    if (linked && !options.has(linked.id)) options.set(linked.id, linked)
  }
  const members = [...options.values()]
  if (!task.sheetUrl) {
    const summary = await getTaskElapsedSummary(
      task.id,
      links.map((link) => link.memberId),
    )
    return (
      <TaskItem
        bare
        task={task}
        members={members}
        taskSheetMembers={links}
        avgElapsedSeconds={summary.avgElapsedSeconds}
      />
    )
  }
  return <InitiativeActions task={task} members={members} taskSheetMembers={links} />
}

/**
 * Fila Supabase en streaming: stats scoped de ESTA iniciativa (tareas/última)
 * derivadas en memoria de la unión ya cargada (sin fetch extra).
 * Pills/filtros no esperan este fetch.
 */
async function SupabaseRowSection({
  schemaId,
  name,
  href,
  context,
  desde,
  hasta,
  scopedData,
  maxGapToleranceSeconds,
  archivedAt = null,
}: {
  schemaId: string
  name: string
  href: string
  context: string | null
  desde: string
  hasta: string
  scopedData: Promise<SeguimientoScopedData>
  maxGapToleranceSeconds?: number
  archivedAt?: string | null
}) {
  const scoped = await scopedData
  const mine = scoped.scopedDeliveries.filter((d) => d.schema_id === schemaId)
  const uniq = dedupeDeliveries(mine)
  let ultimaIso: string | null = null
  for (const row of uniq) {
    if (!ultimaIso || row.submitted_at > ultimaIso) ultimaIso = row.submitted_at
  }
  return (
    <SupabaseInitiativeRow
      bare
      schemaId={schemaId}
      name={name}
      href={href}
      tareasHoy={uniq.length}
      periodoLabel={desde === hasta ? "hoy" : "en el rango"}
      ultimaIso={ultimaIso}
      context={context}
      {...(maxGapToleranceSeconds !== undefined ? { maxGapToleranceSeconds } : null)}
      archivedAt={archivedAt}
    />
  )
}

/**
 * /seguimiento (supervisor) — vista ÚNICA de Iniciativas, parent =
 * Iniciativas:
 *
 * TOP: rango desde/hasta + vista rápida de iniciativas (pills favoritas +
 * "+ N más" con buscador) y filtrado single-select vía ?schema=<id|nombre>
 * (UN solo valor, como siempre). Un click en una pill = server render que
 * despliega TODO el rango de ESA iniciativa: KPIs agregados, reporte por
 * día, timelines y member dialog filtrados (reportSchema = schema_id
 * concreto), MÁS las pills de célula DEPENDIENTES de la iniciativa (debajo
 * del filtro: propia primero + células con movimiento en el rango). Sin
 * segundo click, sin badge intermedio, sin config separada. El popover "+ N
 * más" administra QUÉ pills se ven (favoritos per-user en
 * seguimiento_prefs); NUNCA concatena iniciativas en la vista. URL explícita
 * manda (no pisa prefs, vale aunque salga de los favoritos); sin ?schema= se
 * selecciona la primera visible con redirect: cero dead-ends y CERO fetch de
 * reporte/KPIs/timelines en ese camino.
 *
 * La Sheets seleccionada despliega su detalle INLINE (misma
 * getTaskSheetView que /tasks/[id], en modo embebido hideOwnFilters: título
 * compacto + Resumen de tiempo + Por miembro del rango ?desde=/¿hasta= y la
 * ?celula= del padre, sin filtros propios) en vez de linkear afuera — UN
 * solo header por bloque, sin TaskItem duplicando el M6 (las tareas sin
 * planilla conservan su TaskItem bare con acciones); cada Supabase, su fila
 * (register/delete) con el reporte ya filtrado debajo.
 * Una sola zona dinámica, misma vista.
 *
 * BOTTOM (último): formas de creación/config — "Nueva tarea" + registro
 * por ID + archivadas. Nada form-like arriba. Un solo Actualizar (scoped a
 * la iniciativa seleccionada), un solo header, un solo empty de iniciativas
 * (sin iniciativas en absoluto).
 *
 * searchParams ?desde=YYYY-MM-DD&hasta=YYYY-MM-DD&schema=<id|nombre>&
 * celula=<nombre>: fechas inválidas → hoy (rango de un día); ?fecha= legacy
 * vale como alias (desde=hasta=fecha); schema ausente → primera visible
 * (redirect); valor desconocido (stale) → redirect a la primera visible;
 * selección fuera de favoritos → se muestra igual + pill extra seleccionada
 * (sin persistir); celula desconocida → la propia (default).
 * Default = `user.celula`; sin célula propia → primera de la lista o null.
 * La propia va primera en las dependientes aunque quede vacía.
 * ?fecha=?celula= compat kept (?q= eliminado: ya no hay búsqueda).
 */
export default async function SeguimientoPage({ searchParams }: Props) {
  const userId = await requireAuth()
  const user = await getUserById(userId)
  if (!user || user.role !== "supervisor") redirect("/")

  const params = await searchParams
  // Rango cerrado [desde, hasta]: default un día (hoy, igual que el ?fecha=
  // anterior); ?fecha= legacy vale como alias desde=hasta=fecha.
  const { desde, hasta } = resolveDateRange(params)

  const registered = await listInitiatives()
  // Gestión de plataforma (085): las ARCHIVADAS salen de las pills pero
  // conservan el historial — se listan en su sección propia (reversible) y
  // siguen resolvibles por ?schema= explícito (deep-link, sin persistir).
  const activeRegistered = registered.filter((initiative) => !initiative.archived_at)
  const archivedRegistered = registered
    .filter((initiative) => initiative.archived_at)
    .sort((a, b) => a.name.localeCompare(b.name, "es"))

  const known = await listCelulas()
  const ownCelula = user.celula
  // Propia primero aunque quede vacía (listCelulas solo trae células con
  // miembros activos); resto en el orden conocido.
  const celulas = ownCelula ? [ownCelula, ...known.filter((c) => c !== ownCelula)] : known
  const fallback = ownCelula ?? celulas[0] ?? null
  const celula = params.celula && celulas.includes(params.celula) ? params.celula : fallback

  // Misma fuente que app/tasks/page.tsx (no duplicar lógica — mismos
  // servicios, mismos componentes/actions; lib/actions/tasks revalida
  // /seguimiento). /tasks sigue viva para deep-links, solo sale del nav.
  const [tasks, archivedTasks, globalMembers, pmUsers, dataVersion] = await Promise.all([
    getAllTasks(),
    getArchivedTasks(),
    listMembersGlobalWithPerson(),
    listUsersByRole("pm"),
    getDataVersion(),
  ])
  // Las archivadas viven en su sección propia; acá solo las activas.
  const activeTasks = tasks.filter((task) => !task.archivedAt)
  // Excluir los members de la PM: el selector de planilla lista TODOS los
  // users/members (cualquier célula, incluidos los supervisores), pero sin la
  // cuenta de Project Manager.
  const pmUserIds = new Set(pmUsers.map((pm) => pm.id))

  const allMemberOptions: MemberOption[] = globalMembers
    .filter((member) => !pmUserIds.has(member.userId))
    .map((member) => ({ id: member.id, name: member.displayName ?? member.name }))
  const memberByNameId = new Map(
    globalMembers.map((member) => [member.id, { id: member.id, name: member.displayName ?? member.name }]),
  )

  // Links + elapsed de planilla: SOLO de las planillas seleccionadas (ver
  // fetch después de resolver la unión). Antes se traían de TODAS las
  // planillas en cada request (N × 2 queries) aunque la vista solo los
  // consume para lo seleccionado — ese era parte del congelamiento al
  // cambiar de célula/pill.

  // Hrefs de pill: GET server-first que preserva rango/célula y fija
  // ?schema= (siempre concreto y único, nunca null — sin "Todas").
  function pillHref(filterValue: string): string {
    const detailParams = new URLSearchParams({ desde, hasta })
    detailParams.set("schema", filterValue)
    if (celula) detailParams.set("celula", celula)
    return `/seguimiento?${detailParams.toString()}`
  }

  // Merge por nombre normalizado (Sheets primero, Supabase después):
  // mismo nombre en ambas → UNA entrada Sheets que captura el schemaId (la
  // pill filtra el reporte igual que una Supabase pura). mergeInitiativeNames
  // nunca colapsa iniciativas DISTINTAS que normalizan igual (cada una
  // conserva su pill).
  const merged = mergeInitiativeNames(
    activeTasks.map((task) => ({
      id: task.id,
      title: task.title,
      sortMs: sortMsOf(task.lastSyncedAt ?? task.createdAt),
    })),
    activeRegistered.map((initiative) => ({
      schemaId: initiative.schema_id,
      name: initiative.name,
      sortMs: Math.max(sortMsOf(initiative.updated_at), sortMsOf(initiative.created_at)),
    })),
  )
  const byName = new Map<string, UnifiedEntry>()
  for (const ref of merged) {
    if (ref.source === "sheets") {
      const task = activeTasks[ref.index]
      byName.set(ref.key, {
        kind: "sheets",
        key: `sheets:${task.id}`,
        name: task.title,
        sortMs: ref.sortMs,
        task,
        schemaId: ref.schemaId,
      })
      continue
    }
    const initiative = activeRegistered[ref.index]
    const context = [initiative.team_owner, initiative.bu, initiative.track]
      .filter((part) => part && part.trim().length > 0)
      .join(" · ")
    // Sin fetch global de stats: el orden usa updated/created y el detalle
    // (tareasHoy/ultima) se calcula scoped SOLO para la seleccionada.
    byName.set(ref.key, {
      kind: "supabase",
      key: `supabase:${initiative.schema_id}`,
      name: initiative.name,
      sortMs: ref.sortMs,
      schemaId: initiative.schema_id,
      href: pillHref(initiative.schema_id),
      tareasHoy: 0,
      ultimaIso: null,
      context: context.length > 0 ? context : null,
      maxGapToleranceSeconds: initiative.max_gap_tolerance_seconds,
    })
  }
  // Archivadas de plataforma (085): fuera de las pills, pero resolvibles por
  // ?schema= explícito (deep-link a su reporte histórico, sin persistir).
  const archivedBySchemaId = new Map(
    archivedRegistered.map((initiative) => {
      const context = [initiative.team_owner, initiative.bu, initiative.track]
        .filter((part) => part && part.trim().length > 0)
        .join(" · ")
      const entry: UnifiedEntry = {
        kind: "supabase",
        key: `supabase:${initiative.schema_id}`,
        name: initiative.name,
        sortMs: 0,
        schemaId: initiative.schema_id,
        href: pillHref(initiative.schema_id),
        tareasHoy: 0,
        ultimaIso: null,
        context: context.length > 0 ? context : null,
        maxGapToleranceSeconds: initiative.max_gap_tolerance_seconds,
      }
      return [initiative.schema_id, entry] as const
    }),
  )

  // Vista rápida + single-select (2026-09-23): ?schema= con UN solo valor
  // (schema_id, task id o nombre por compat legacy — las comas NO se parten:
  // "a,b" es un token opaco que no resuelve y cae al default).
  // - URL explícita manda: filtra el reporte y NO toca las prefs (un
  //   deep-link compartido no pisa lo guardado; solo el popover "+ N más"
  //   guarda la vista rápida, con debounce en el cliente). Vale aunque la
  //   iniciativa no esté en los favoritos: se muestra igual + pill extra
  //   seleccionada (sin persistir).
  // - Las prefs guardan el conjunto VISIBLE (favoritos en orden del usuario),
  //   nunca la selección: sin prefs, la vista rápida = TODO el catálogo
  //   (compat hacia atrás hasta que el usuario la cure).
  // - Claves que ya no existen se dropean en silencio (nunca rompen la vista).
  // - Sin ?schema= válido al renderizar → redirect a la primera visible
  //   (nunca vista "Todas", URL siempre compartible).
  const rawSchema = Array.isArray(params.schema) ? (params.schema[0] ?? "") : (params.schema ?? "")
  const schemaParam = rawSchema.trim()
  const bySchemaId = new Map<string, UnifiedEntry>()
  const byTaskId = new Map<string, UnifiedEntry>()
  for (const entry of byName.values()) {
    if (entry.kind === "supabase") bySchemaId.set(entry.schemaId, entry)
    else {
      byTaskId.set(entry.task.id, entry)
      if (entry.schemaId) bySchemaId.set(entry.schemaId, entry)
    }
  }

  function resolveFilterValue(value: string): UnifiedEntry | undefined {
    return (
      bySchemaId.get(value) ??
      archivedBySchemaId.get(value) ??
      byTaskId.get(value) ??
      [...byName.values()].find(
        (entry) => normalizeInitiativeName(entry.name) === normalizeInitiativeName(value),
      )
    )
  }

  // Catálogo completo (para resolver prefs y fallback): la selección
  // ?schema= filtra el reporte + detalle, nunca esta lista. Se calcula ANTES
  // del reporte para poder redirigir sin fetch global.
  const visible = [...byName.values()].sort((a, b) => b.sortMs - a.sortMs || a.name.localeCompare(b.name, "es"))

  // Pills serializables: nombre + href single (deep-link/progresivo) +
  // filterValue (?schema= de ESTA pill) para persistir la vista rápida.
  const pillEntries: PillEntry[] = visible.map((entry) => {
    const filterValue = entry.kind === "supabase" ? entry.schemaId : (entry.schemaId ?? entry.task.id)
    return {
      key: entry.key,
      name: entry.name,
      href: pillHref(filterValue),
      filterValue,
    }
  })
  // Agrupadas por fuente, ALFABÉTICAS dentro de cada columna (spec 2026-09):
  // "Planillas" (Sheets) y "Plataforma" (Supabase) en dos columnas.
  const pillGroups: InitiativePillGroup[] = [
    {
      label: "Planillas",
      entries: pillEntries
        .filter((entry) => visible.find((v) => v.key === entry.key)?.kind === "sheets")
        .sort((a, b) => a.name.localeCompare(b.name, "es")),
    },
    {
      label: "Plataforma",
      entries: pillEntries
        .filter((entry) => visible.find((v) => v.key === entry.key)?.kind === "supabase")
        .sort((a, b) => a.name.localeCompare(b.name, "es")),
    },
  ]

  // Un solo empty (sin iniciativas en absoluto): cero fetch de
  // reporte/KPIs/timelines en ese camino.
  const showEmpty = visible.length === 0

  function filterValueOf(entry: UnifiedEntry): string {
    return entry.kind === "supabase" ? entry.schemaId : (entry.schemaId ?? entry.task.id)
  }

  // Vista rápida (favoritos en orden del usuario): prefs si existen, si no
  // TODO el catálogo (compat hacia atrás hasta que el usuario la cure).
  // Stale se dropea; si todo quedó stale, primera del catálogo.
  let visibleEntries: UnifiedEntry[] = []
  if (!showEmpty) {
    const stored = await getSeguimientoPrefs(userId)
    if (stored.length > 0) {
      const seen = new Set<string>()
      for (const value of stored) {
        const entry = resolveFilterValue(value)
        if (!entry || seen.has(entry.key)) continue
        // Las archivadas de plataforma no entran a la vista rápida (stale
        // para las pills): solo se ven por ?schema= explícito o su sección.
        if (entry.kind === "supabase" && archivedBySchemaId.has(entry.schemaId)) continue
        seen.add(entry.key)
        visibleEntries.push(entry)
      }
    }
    if (visibleEntries.length === 0) visibleEntries = [...visible]
  }
  const visibleKeys = visibleEntries.map((entry) => entry.key)

  // Selección single: explícita si resuelve (aunque salga de los favoritos),
  // si no primera visible. Stale explícito → redirect a la primera visible;
  // sin ?schema= → redirect a la primera visible (redirect-to-first de
  // siempre, ahora sobre favoritos).
  let selected: UnifiedEntry | undefined
  if (!showEmpty) {
    if (schemaParam) {
      selected = resolveFilterValue(schemaParam)
      if (!selected) redirect(pillHref(filterValueOf(visibleEntries[0] as UnifiedEntry)))
    } else {
      redirect(pillHref(filterValueOf(visibleEntries[0] as UnifiedEntry)))
    }
  }
  const active = selected as UnifiedEntry | undefined

  // Tolerancia propia de la iniciativa de plataforma vista (085, UNA query
  // por render): el reporte la reutiliza en todos sus días (0 queries por
  // día). Sin schema (planilla pura) no se consulta.
  const supabaseToleranceSeconds = active?.schemaId
    ? await getInitiativeToleranceSeconds(active.schemaId)
    : undefined

  // reportSchema SIEMPRE concreto (nunca null): las Sheets puras usan su
  // task.id como scope (scoped vacío, sin fetch global); las mergeadas y
  // Supabase usan su schema_id. En empty no hay reporte ("").
  const reportSchema: string = active
    ? (active.schemaId ?? (active.kind === "sheets" ? active.task.id : ""))
    : ""
  const selectedKey = active?.key ?? null
  const activeFallbackFilter = active ? filterValueOf(active) : ""

  // Promedios por iniciativa del ACTIVO (R5/C3): SOLO su taskId
  // (`supabase:<schema>` para plataforma o la entrada de planilla mergeada, id
  // de tarea para planilla pura), nunca el catálogo entero. Filas persistidas
  // (084) leídas por el service — 0 agregación al vuelo (R8) — y se le pasa el
  // roster ya cargado (`globalMembers`) para no repetir la query.
  const activeMetricsTaskId = active
    ? initiativeMetricsTaskId({
        schemaId: active.schemaId,
        taskId: active.kind === "sheets" ? active.task.id : null,
      })
    : ""
  const initiativeMetrics =
    active && activeMetricsTaskId
      ? await getBachesInitiativeMetrics(
          [{ taskId: activeMetricsTaskId, taskTitle: active.name }],
          globalMembers,
        )
      : []

  // Shipping (título "Shipping"): vista unificada sin células — se ignora
  // ?celula= (sin redirigir, solo no se aplica) y no se renderizan
  // DependentCelulasSection/CelulaTabs/filtro de célula.
  const isShipping = active !== undefined && active.kind === "sheets" && isShippingTask(active.task)
  const effectiveCelula = isShipping ? null : celula

  // Links + scoped de la ÚNICA iniciativa que la vista consume: se crean como
  // PROMESAS sin await (el fetch arranca ya, pero el parent NO bloquea el
  // primer paint). Los hijos en <Suspense> los resuelven: pills/filtros
  // pintan primero. En pill Supabase o empty las promesas resuelven vacío
  // (cero fetch extra).
  const activeTaskId = active?.kind === "sheets" ? active.task.id : null
  const sheetLinksPromise: Promise<SheetLinks> = activeTaskId
    ? listTaskSheetMembers(activeTaskId)
    : Promise.resolve([])
  const scopedDataPromise = createScopedDataPromise(active, showEmpty, desde, hasta)

  // Hrefs de célula puros y testeables (preservan el ?schema= crudo +
  // rango): los comparten el server (DependentCelulasSection) y los tests.
  // buildSeguimientoCelulaHref no cambia de firma: el ?schema= único viaja
  // como siempre.
  // Solo-Sheets pura (sin scope Supabase): dependientes por links de planilla.
  // Con scope Supabase, por movimiento scoped de la iniciativa.
  const sheetsPure = active?.kind === "sheets" && !active.schemaId ? true : false
  // El reporte Supabase de una Sheets pura CON planilla es vacío por diseño
  // (scoped vacío) y solo pintaría la card "Sin movimiento" debajo de datos
  // reales: se saltea la sección entera.
  const hideSupabaseReport =
    active?.kind === "sheets" && !active.schemaId && Boolean(active.task.sheetUrl) ? true : false

  // Detalle Sheets INLINE de la planilla seleccionada (misma fuente que
  // /tasks/[id]: vista completa + goals) dentro de <SheetDetailSection>
  // (Suspense): el TaskSheetDetail va en modo embebido (hideOwnFilters) y
  // consume el rango ?desde=/¿hasta= y ?celula= del padre. Su título compacto
  // es el ÚNICO header (sin TaskItem bare duplicando el M6); las tareas sin
  // planilla conservan su TaskItem bare con acciones (render directo, sin
  // fetch pesado).

  // Targets del vínculo manual ("Sin vincular" → combo): TODOS los
  // miembros de TODAS las células (globalMembers sin filtrar por célula),
  // deduplicados por persona y ordenados por nombre. Sin personId no hay a
  // quién vincular.
  const linkTargets = (() => {
    const byPerson = new Map<string, { displayName: string; celula: string | null }>()
    for (const member of globalMembers) {
      if (!member.personId) continue
      const displayName = member.displayName ?? member.name
      if (!byPerson.has(member.personId)) {
        byPerson.set(member.personId, { displayName, celula: member.celula ?? null })
      }
    }
    return [...byPerson.entries()]
      .map(([personId, info]) => ({ personId, displayName: info.displayName, celula: info.celula }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName, "es"))
  })()

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <SyncWatcher initialDataVersion={dataVersion} />
      <PageHeader eyebrow="Seguimiento" title="Iniciativas" />

      {/* TOP (parent): rango + Actualizar único, vista rápida de iniciativas
          (pills favoritas + "+ N más" con buscador, ?schema= single) y
          células dependientes. */}
      <AppleCard>
        <div className="space-y-4">
          <SeguimientoFilters desde={desde} hasta={hasta} schema={activeFallbackFilter} celula={effectiveCelula} />
          {showEmpty ? (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <CheckSquareIcon />
                </EmptyMedia>
                <EmptyTitle>Sin iniciativas</EmptyTitle>
              </EmptyHeader>
              <EmptyContent>
                <EmptyDescription>
                  Creá la primera tarea abajo — si le pegás una planilla, el sistema importa los conteos automáticamente.
                </EmptyDescription>
              </EmptyContent>
            </Empty>
          ) : (
            <InitiativeMultiFilter
              groups={pillGroups}
              visibleKeys={visibleKeys}
              selectedKey={selectedKey}
            />
          )}
        </div>
      </AppleCard>

      {/* Zona dinámica: la seleccionada despliega su detalle INLINE (sin
          badge de fuente, sin second click). Las células dependientes viven
          ACÁ — un nivel de jerarquía debajo del filtro (spec 2026-09).
          Barra de acciones de la sheets seleccionada: Editar + Archivar
          (corta el sync del worker) con la MISMA lógica del listado. */}
      {!showEmpty && active ? (
        <div className="space-y-4">
          {/* Shipping: sin células dependientes (vista unificada) */}
          {isShipping ? null : (
          <Suspense fallback={<CelulaTabsSkeleton />}>
            <DependentCelulasSection
              basePath="/seguimiento"
              celulas={celulas}
              ownCelula={ownCelula}
              celula={celula}
              globalMembers={globalMembers}
              sheetsPure={sheetsPure}
              sheetLinks={sheetLinksPromise}
              scopedData={scopedDataPromise}
              desde={desde}
              hasta={hasta}
              schemaParam={schemaParam}
              activeFallback={activeFallbackFilter}
            />
          </Suspense>
          )}
          {active.kind === "sheets" ? (
            <div key={active.key} className="space-y-4">
              <Suspense fallback={<ChromeSkeleton />}>
                <ActiveSheetChrome
                  task={active.task}
                  sheetLinks={sheetLinksPromise}
                  allMemberOptions={allMemberOptions}
                  memberByNameId={memberByNameId}
                />
              </Suspense>
              {active.task.sheetUrl ? (
                <Suspense fallback={<SheetDetailSkeleton />}>
                  <SheetDetailSection
                    userId={userId}
                    taskId={active.task.id}
                    celula={effectiveCelula}
                    desde={desde}
                    hasta={hasta}
                    viewerCelula={ownCelula}
                    isShipping={isShippingTask(active.task)}
                    withAggregatedReport={sheetsPure}
                  />
                </Suspense>
              ) : null}
            </div>
          ) : (
            <Suspense key={active.key} fallback={<SupabaseRowSkeleton />}>
              <SupabaseRowSection
                schemaId={active.schemaId}
                name={active.name}
                href={active.href}
                context={active.context}
                desde={desde}
                hasta={hasta}
                scopedData={scopedDataPromise}
                maxGapToleranceSeconds={active.maxGapToleranceSeconds}
                archivedAt={registered.find((row) => row.schema_id === active.schemaId)?.archived_at ?? null}
              />
            </Suspense>
          )}
        </div>
      ) : null}

      {!showEmpty && active && !hideSupabaseReport ? (
        <Suspense fallback={<ReportSkeleton />}>
          <ReportSection
            celula={effectiveCelula}
            desde={desde}
            hasta={hasta}
            reportSchema={reportSchema}
            userId={userId}
            ownCelula={ownCelula}
            linkTargets={linkTargets}
            roster={globalMembers}
            scopedData={scopedDataPromise}
            shippingMode={isShipping}
            {...(supabaseToleranceSeconds !== undefined ? { supabaseToleranceSeconds } : null)}
          />
        </Suspense>
      ) : null}

      {/* Promedios por iniciativa del activo (R5, C3): se monta a NIVEL de
          página — no dentro del reporte — porque el reporte Supabase se omite
          para la planilla con sheet (`hideSupabaseReport`) y también sin
          movimiento, y la sección debe verse igual (con "sin datos" cuando no
          hay filas persistidas). Mismo componente COMPARTIDO para supervisor y
          PM ⇒ paridad por construcción. */}
      {!showEmpty && active ? (
        <BachesInitiativeMetrics
          groups={initiativeMetrics}
          desde={desde}
          hasta={hasta}
          showEmpty
        />
      ) : null}

      {/* BOTTOM: creación al final — 2 cards colapsables en 2 columnas,
          nada form-like arriba. <details> nativo: server-friendly, sin
          estado global, colapsado por defecto. */}
      <div className="grid gap-4 md:grid-cols-2">
        <AppleCard>
          <details className="group">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2">
              <AppleCardTitle>Nueva iniciativa sheets</AppleCardTitle>
              <ChevronDownIcon className="size-4 text-muted-foreground transition-transform group-open:rotate-180" aria-hidden />
            </summary>
            <div className="mt-3">
              <TaskForm members={allMemberOptions} />
            </div>
          </details>
        </AppleCard>
        <AppleCard>
          <details className="group">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2">
              <AppleCardTitle>Nueva iniciativa plataforma</AppleCardTitle>
              <ChevronDownIcon className="size-4 text-muted-foreground transition-transform group-open:rotate-180" aria-hidden />
            </summary>
            <div className="mt-3">
              <RegisterInitiativeForm />
            </div>
          </details>
        </AppleCard>
      </div>
      {archivedTasks.length > 0 ? (
        <AppleCard>
          <details className="group">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2">
              <AppleCardTitle>Archivadas ({archivedTasks.length})</AppleCardTitle>
              <ChevronDownIcon className="size-4 text-muted-foreground transition-transform group-open:rotate-180" aria-hidden />
            </summary>
            <ul className="mt-2 space-y-3">
              {archivedTasks.map((task) => (
                <TaskItem key={task.id} task={task} members={allMemberOptions} archived />
              ))}
            </ul>
          </details>
        </AppleCard>
      ) : null}
      {archivedRegistered.length > 0 ? (
        <AppleCard>
          <details className="group">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2">
              <AppleCardTitle>Archivadas plataforma ({archivedRegistered.length})</AppleCardTitle>
              <ChevronDownIcon className="size-4 text-muted-foreground transition-transform group-open:rotate-180" aria-hidden />
            </summary>
            <ul className="mt-2 space-y-3">
              {archivedRegistered.map((initiative) => (
                <SupabaseInitiativeRow
                  key={initiative.schema_id}
                  schemaId={initiative.schema_id}
                  name={initiative.name}
                  href={pillHref(initiative.schema_id)}
                  tareasHoy={0}
                  periodoLabel="en el rango"
                  ultimaIso={null}
                  context={
                    [initiative.team_owner, initiative.bu, initiative.track]
                      .filter((part) => part && part.trim().length > 0)
                      .join(" · ") || null
                  }
                  maxGapToleranceSeconds={initiative.max_gap_tolerance_seconds}
                  archivedAt={initiative.archived_at}
                />
              ))}
            </ul>
          </details>
        </AppleCard>
      ) : null}
    </div>
  )
}
