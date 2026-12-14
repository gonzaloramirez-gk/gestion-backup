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
import {
  RegisterInitiativeForm,
  SupabaseInitiativeRow,
} from "@/components/feature/seguimiento/supabase-initiative-row"
import { TaskForm } from "@/components/feature/task-form"
import { TaskItem } from "@/components/feature/task-item"
import { SyncWatcher } from "@/components/feature/sync-watcher"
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
import { getCurrentUser } from "@/lib/auth-guard"
import { listUsersByRole } from "@/lib/db/repos/users-switch"
import { getSeguimientoPrefs } from "@/lib/db/repos/seguimiento-prefs-switch"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch"
import { getInitiativeToleranceSeconds, listDeliveriesByRange, listInitiatives } from "@/lib/db/repos/initiatives-switch"
import type { InitiativeDeliveryRow } from "@/lib/db/schema"
import { listCelulas } from "@/lib/db/repos/people-switch"
import { listTaskSheetMembers } from "@/lib/db/repos/task-sheets-switch"
import { getAllTasks, getArchivedTasks } from "@/lib/services/tasks"
import { isShippingTask } from "@/lib/services/task-sheets"
import { getSheetSeguimientoReport } from "@/lib/services/sheet-range-report"
import { computeInitiativeDayHeader, computeSheetInitiativeDayHeader, headersFromDeliveries } from "@/lib/domain/initiative-day-header"
import { getDataVersion } from "@/lib/db/repos/tasks-switch"
import { withReadOnlyRequest, captureReadOnlyRequest, type ReadOnlyRequestContext } from "@/lib/db/read-request"
import { resolveDateRange } from "@/lib/domain/date"
import { buildSeguimientoCelulaHref, buildSeguimientoGrupoHref, dedupeDeliveries, mergeInitiativeNames, normalizeInitiativeName } from "@/lib/domain/seguimiento"
import type { Task, User } from "@/lib/domain"
import {
  getCelulaRangeReport,
  getGrupoRangeReport,
  getSupervisorRangeReport,
  preloadRpcMatches,
  type CelulaReportPreload,
  type RpcMatch,
} from "@/lib/services/seguimiento"
import { listGroups } from "@/lib/services/task-groups"

export const metadata: Metadata = {
  title: "Seguimiento",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

type Props = {
  searchParams: Promise<{ desde?: string; hasta?: string; fecha?: string; schema?: string; celula?: string; grupo?: string }>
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
    <div className="space-y-4" role="status" aria-label="Cargando reporte de planilla">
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
  includeArchived = false,
): Promise<SeguimientoScopedData> {
  // Pure Sheets use their own coverage loader; no RPC report consumes this data.
  if (!active?.schemaId || showEmpty) return Promise.resolve(EMPTY_SCOPED_DATA)
  return (async (): Promise<SeguimientoScopedData> => {
    // UNA query de rango + filtro en memoria a la iniciativa seleccionada
    // (mismo costo que siempre: el reporte y las células dependientes
    // reutilizan estas promesas, sin re-fetch). Las VISTAS VIVAS no agregan
    // archivadas; el deep-link/histórico explícito de una archivada pasa
    // includeArchived=true para seguir mostrando SUS datos.
    const rangeDeliveries = await listDeliveriesByRange(desde, hasta, { includeArchived })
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
  grupoPersonIds,
  desde,
  hasta,
  reportSchema,
  userId,
  ownCelula,
  linkTargets,
  roster,
  scopedData,
  shippingMode = false,
  suppressEmpty = false,
  supabaseToleranceSeconds,
  readRequest,
}: {
  celula: string | null
  /** Personas del grupo activo (?grupo=): manda sobre celula/supervisor. */
  grupoPersonIds?: ReadonlySet<string> | null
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
   * Mergeada sin movimiento Supabase: el fallback de planilla muestra la hoja
   * (si tiene días); esta sección no pinta la card "Sin movimiento".
   */
  suppressEmpty?: boolean
  /**
   * Máximo tolerable de la iniciativa de plataforma vista (085): el parent
   * lo resuelve UNA vez por reporte y los días lo reutilizan (0 queries por
   * día). Ausente = constante legacy.
   */
  supabaseToleranceSeconds?: number
  readRequest: ReadOnlyRequestContext
}) {
  return readRequest.run(async () => {
  const scoped = await scopedData
  // Mergeada sin movimiento Supabase: el fallback de planilla muestra la hoja
  // (si tiene días); esta sección no pinta la card "Sin movimiento".
  if (suppressEmpty && !scoped.hasMovement) return null
  const preload: CelulaReportPreload = {
    roster,
    deliveries: scoped.scopedDeliveries,
    matches: scoped.matches,
    rangeDeliveries: scoped.rangeDeliveries,
    ...(supabaseToleranceSeconds !== undefined ? { supabaseToleranceSeconds } : null),
  }
  const range = grupoPersonIds
    ? await getGrupoRangeReport(grupoPersonIds, desde, hasta, reportSchema, preload)
    : celula
      ? await getCelulaRangeReport(celula, desde, hasta, reportSchema, preload)
      : await getSupervisorRangeReport(userId, desde, hasta, reportSchema, preload)
  // Encabezado del día (decisión 2026-09): promedio DEL DÍA EN VISTA con
  // TODOS los usuarios del día (sin filtro de célula), derivado de las
  // entregas scoped YA cargadas (0 agregación histórica, 0 queries nuevas).
  const dayHeaders = Object.fromEntries(
    headersFromDeliveries(scoped.scopedDeliveries, scoped.matches, supabaseToleranceSeconds),
  )
  return (
    <SeguimientoRangeReport
      range={range}
      hasMovement={scoped.hasMovement}
      schema={reportSchema}
      celula={celula}
      ownCelula={ownCelula}
      linkTargets={linkTargets}
      shippingMode={shippingMode}
      dayHeaders={dayHeaders}
      {...(supabaseToleranceSeconds !== undefined ? { pauseToleranceSeconds: supabaseToleranceSeconds } : null)}
    />
  )
  })
}

/**
 * Vista agregada de planilla en streaming (2026-09-24, "una vista = un dato"):
 * EL ÚNICO camino de cálculo para planilla en /seguimiento. Rango chico
 * (≤7 días) scoped a desde/hasta + célula; rango grande = path viejo
 * unscoped (sin filas scoped la agregada queda vacía, sin segundo cálculo).
 * Monta el MISMO `SeguimientoRangeReport` que plataforma (encabezado del
 * día + Día en línea + Focos + diálogo de miembro) desde el MISMO fetch
 * (`getTaskSheetView` + justificaciones/holidays) — sin fetch paralelo que
 * rompa el streaming. El detalle embebido (`TaskSheetDetail`) YA NO se monta
 * acá (vive solo en /tasks/[id]): con una sola vista no hay dos números para
 * el mismo miembro/día. Lo montan la pill Sheets pura (`SheetAggregatedSection`)
 * y el fallback de mergeadas (`MergedSheetFallbackSection`, solo sin
 * movimiento Supabase); las Supabase nunca pagan este fetch.
 */
type SheetAggregatedArgs = {
  userId: string
  taskId: string
  celula: string | null
  desde: string
  hasta: string
  viewerCelula: string | null
  isShipping?: boolean
  readRequest: ReadOnlyRequestContext
}

/**
 * Fetch + render compartido de la agregada de planilla (un solo camino de
 * cálculo): lo usan la pill Sheets pura y el fallback de mergeadas.
 */
async function fetchSheetAggregatedReport(args: SheetAggregatedArgs) {
  const { userId, taskId, celula, desde, hasta, viewerCelula, isShipping = false, readRequest } = args
  return readRequest.run(async () => {
  const viewer = { id: userId, role: "supervisor" as const }
  // Rango chico (≤7 días) scoped a desde/hasta + célula; rango
  // grande/invertido → null = path viejo unscoped. Una sola fuente de verdad
  // (scopedSheetRangeDates, mismo helper que el writer): no duplicar el loop.
  // Shipping: mismo rango scoped pero con roster global (globalRoster): los
  // stats siguen acotados al rango y solo se levanta la restricción de roster
  // propio del supervisor.
  const { detail: sheetDetail, range: sheetRange, globalReport } = await getSheetSeguimientoReport({
    viewer, taskId, celula, desde, hasta, isShipping,
  })
  // TODO(heal-writes): getTaskSheetView puede recomputar stats viejos
  // (recomputeTaskSheetDates) antes de servir; si la agregada tarda, mover el
  // saneado a background y servir lo persistido primero.
  // Vista agregada de planilla (KPIs + Día en línea + Focos): mismo componente
  // y misma capa canónica que plataforma. Solo con movimiento (sin días no hay
  // nada que mostrar — ya no existe el detalle embebido como fallback).
  const sheetRangeWithMovement = sheetRange && sheetRange.days.length > 0 ? sheetRange : null
  if (!sheetRangeWithMovement) return null
  // Encabezado del día GLOBAL (todas las células, sin filtro): el loader
  // comparte insumos con la vista scoped y conserva la misma capa canónica.
  // La vista (Día en línea, Focos)
  // SIGUE con la célula vista. Sin fetch global necesario (ya global) o ante
  // fallo, fallback a la derivación scoped (la vista nunca rompe).
  const sheetDayHeaders: Record<string, ReturnType<typeof computeInitiativeDayHeader>> =
    globalReport?.headers ?? Object.fromEntries(sheetRangeWithMovement.days.map((day) => [day.artDate, computeSheetInitiativeDayHeader(day)]))
  return (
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
      dayHeaders={sheetDayHeaders}
      {...(globalReport?.hourlyTasks ? { hourlyTasks: globalReport.hourlyTasks } : null)}
    />
  )
  })
}

/** Agregada de planilla para la pill Sheets pura. */
async function SheetAggregatedSection(args: SheetAggregatedArgs) {
  return fetchSheetAggregatedReport(args)
}

/**
 * Fallback de planilla para entradas MERGEADAS (tarea Sheets + iniciativa
 * Supabase del mismo nombre) cuyo lado Supabase NO tiene movimiento en el
 * rango. Sin esto, una planilla con datos reales queda invisible: la vista
 * mergeada solo monta el reporte Supabase (vacío). Con movimiento Supabase no
 * monta nada (la agregada Supabase manda, como siempre) — una sola vista, un
 * solo dato.
 */
async function MergedSheetFallbackSection(args: SheetAggregatedArgs & { scopedData: Promise<SeguimientoScopedData> }) {
  const scoped = await args.scopedData
  if (scoped.hasMovement) return null
  return fetchSheetAggregatedReport(args)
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
  taskGroups,
  grupoActivoId,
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
  /** Grupos de tareas para el desplegable final de la fila de células. */
  taskGroups: Awaited<ReturnType<typeof listGroups>>
  /** Grupo activo (?grupo=) o null; excluyente con `celula`. */
  grupoActivoId: string | null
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
      groups={taskGroups.map((g) => ({
        id: g.id,
        label: g.name,
        href: buildSeguimientoGrupoHref(basePath, { desde, hasta, schemaParam, activeFallback, grupoId: g.id }),
      }))}
      activeGroupId={grupoActivoId}
    />
  )
}

/**
 * Fila básica de una tarea Sheets en streaming (2026-09-24, "una vista =
 * un dato"): `TaskItem` bare con acciones (editar/archivar/eliminar). Vive en
 * su propio <Suspense> para no bloquear pills/filtros. Va SIEMPRE, con o sin
 * `sheetUrl`, ARRIBA de su agregada (`SheetAggregatedSection`): una planilla
 * push-only (sin hoja vinculada, p.ej. hoja privada empujada por Apps Script)
 * también muestra su reporte desde `task_sheet_rows`. Igual que las Supabase
 * muestran su `SupabaseInitiativeRow` con acciones.
 */
async function SheetBareSection({
  task,
  sheetLinks,
  allMemberOptions,
}: {
  task: Task
  sheetLinks: Promise<SheetLinks>
  allMemberOptions: MemberOption[]
}) {
  const links = await sheetLinks
  return (
    <TaskItem
      bare
      linkToDetail={false}
      task={task}
      members={allMemberOptions}
      taskSheetMembers={links}
    />
  )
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
 * despliega TODO el rango de ESA iniciativa: encabezado del día, reporte por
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
 * La Sheets pura seleccionada despliega SOLO su vista agregada INLINE
 * (2026-09-24, "una vista = un dato"): el MISMO `SeguimientoRangeReport`
 * que plataforma (KPIs + Día en línea + Focos + diálogo de miembro),
 * construido desde `getTaskSheetView` + `getSheetRangeReport` con el rango
 * ?desde=/¿hasta= y la ?celula= del padre. El detalle embebido
 * (`TaskSheetDetail`) YA NO se monta en /seguimiento (vive solo en
 * /tasks/[id]): una sola vista = un solo número para el mismo miembro/día.
 * Las tareas sin planilla conservan su TaskItem bare con acciones; las
 * mergeadas usan el reporte Supabase scoped; cada Supabase, su fila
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
  const user = await getCurrentUser()
  if (!user || user.role !== "supervisor") redirect("/")
  const userId = user.id

  return withReadOnlyRequest(() => SeguimientoPageContent({ searchParams, userId, user }))
}

async function SeguimientoPageContent({ searchParams, userId, user }: {
  searchParams: Props["searchParams"]
  userId: string
  user: User
}) {
  // React renders Suspense children later: pass an explicit captured scope.
  const readRequest = captureReadOnlyRequest()
  const params = await searchParams
  // Rango cerrado [desde, hasta]: default un día (hoy, igual que el ?fecha=
  // anterior); ?fecha= legacy vale como alias desde=hasta=fecha.
  const { desde, hasta } = resolveDateRange(params)

  const [registered, known, tasks, archivedTasks, globalMembers, pmUsers, dataVersion, taskGroups] = await Promise.all([
    listInitiatives(),
    listCelulas(),
    getAllTasks(),
    getArchivedTasks(),
    listMembersGlobalWithPerson(),
    listUsersByRole("pm"),
    getDataVersion(),
    listGroups(),
  ])
  // Gestión de plataforma (085): las ARCHIVADAS salen de las pills pero
  // conservan el historial — se listan en su sección propia (reversible) y
  // siguen resolvibles por ?schema= explícito (deep-link, sin persistir).
  const activeRegistered = registered.filter((initiative) => !initiative.archived_at)
  const archivedRegistered = registered
    .filter((initiative) => initiative.archived_at)
    .sort((a, b) => a.name.localeCompare(b.name, "es"))

  const ownCelula = user.celula
  // Propia primero aunque quede vacía (listCelulas solo trae células con
  // miembros activos); resto en el orden conocido.
  const celulas = ownCelula ? [ownCelula, ...known.filter((c) => c !== ownCelula)] : known
  const fallback = ownCelula ?? celulas[0] ?? null
  const celula = params.celula && celulas.includes(params.celula) ? params.celula : fallback
  // Grupo de tareas (?grupo=): scope EXCLUYENTE con la célula (decisión del
  // usuario 2026-12-14). Grupo inválido/inexistente → se ignora (fallback a
  // la célula como hoy). Con grupo válido manda el grupo: las píldoras de
  // célula quedan sin ninguna activa y el reporte Plataforma filtra por las
  // personas del grupo (cross-célula); en planillas puras no filtra (sin
  // filtro de célula, vía effectiveCelula=null más abajo).
  const grupoActivo = params.grupo ? taskGroups.find((g) => g.id === params.grupo) : undefined
  const grupoPersonIds = grupoActivo ? new Set(grupoActivo.members.map((m) => m.personId)) : null

  // Misma fuente que app/tasks/page.tsx (no duplicar lógica — mismos
  // servicios, mismos componentes/actions; lib/actions/tasks revalida
  // /seguimiento). /tasks sigue viva para deep-links, solo sale del nav.
  // Las archivadas viven en su sección propia; acá solo las activas.
  const activeTasks = tasks.filter((task) => !task.archivedAt)
  // Excluir los members de la PM: el selector de planilla lista TODOS los
  // users/members (cualquier célula, incluidos los supervisores), pero sin la
  // cuenta de Project Manager.
  const pmUserIds = new Set(pmUsers.map((pm) => pm.id))

  const allMemberOptions: MemberOption[] = globalMembers
    .filter((member) => !pmUserIds.has(member.userId))
    .map((member) => ({ id: member.id, name: member.displayName ?? member.name }))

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
    if (grupoActivo) detailParams.set("grupo", grupoActivo.id)
    else if (celula) detailParams.set("celula", celula)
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
  // reporte/encabezado/timelines en ese camino.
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

  // Shipping (título "Shipping"): vista unificada sin células — se ignora
  // ?celula= (sin redirigir, solo no se aplica) y no se renderizan
  // DependentCelulasSection/CelulaTabs/filtro de célula.
  // Grupo activo: excluyente — effectiveCelula null (sin filtro de célula en
  // planillas) y el reporte Plataforma va por getGrupoRangeReport.
  const isShipping = active !== undefined && active.kind === "sheets" && isShippingTask(active.task)
  const effectiveCelula = isShipping || grupoActivo ? null : celula

  // Links + scoped de la ÚNICA iniciativa que la vista consume: se crean como
  // PROMESAS sin await (el fetch arranca ya, pero el parent NO bloquea el
  // primer paint). Los hijos en <Suspense> los resuelven: pills/filtros
  // pintan primero. En pill Supabase o empty las promesas resuelven vacío
  // (cero fetch extra).
  const activeTaskId = active?.kind === "sheets" ? active.task.id : null
  const sheetLinksPromise: Promise<SheetLinks> = activeTaskId
    ? listTaskSheetMembers(activeTaskId)
    : Promise.resolve([])
  // Si el scope ES una iniciativa archivada (deep-link/histórico por
  // ?schema=), la lectura explícita la incluye; en las vistas vivas las
  // archivadas quedan excluidas por default.
  const activeArchived = Boolean(
    active?.schemaId && registered.find((row) => row.schema_id === active.schemaId)?.archived_at,
  )
  const scopedDataPromise = createScopedDataPromise(active, showEmpty, desde, hasta, activeArchived)

  // Hrefs de célula puros y testeables (preservan el ?schema= crudo +
  // rango): los comparten el server (DependentCelulasSection) y los tests.
  // buildSeguimientoCelulaHref no cambia de firma: el ?schema= único viaja
  // como siempre.
  // Solo-Sheets pura (sin scope Supabase): dependientes por links de planilla.
  // Con scope Supabase, por movimiento scoped de la iniciativa.
  const sheetsPure = active?.kind === "sheets" && !active.schemaId ? true : false
  // El reporte Supabase de una Sheets pura es vacío por diseño (scoped vacío) y
  // solo pintaría la card "Sin movimiento" debajo de datos reales: se saltea la
  // sección entera. NO depende de `sheetUrl`: una planilla push-only (sin hoja
  // vinculada, p.ej. hoja privada empujada por Apps Script) también es Sheets pura.
  const hideSupabaseReport = sheetsPure

  // Mergeada (tarea Sheets + iniciativa Supabase del MISMO nombre, una sola
  // pill): el reporte Supabase manda cuando tiene movimiento en el rango; sin
  // él, el fallback de planilla muestra la hoja (si tiene días) y el reporte
  // Supabase no pinta la card "Sin movimiento".
  const mergedTask = active?.kind === "sheets" && active.schemaId ? active.task : null

  // Vista agregada de planilla (2026-09-24, "una vista = un dato"): las
  // planillas puras montan el MISMO `SeguimientoRangeReport` que plataforma
  // (KPIs + Día en línea + Focos + diálogo); las mergeadas SIN movimiento
  // Supabase lo montan vía fallback (con movimiento, su agregada ya es el
  // reporte Supabase scoped). El detalle embebido
  // (`TaskSheetDetail`) YA NO se monta en /seguimiento (vive solo en
  // /tasks/[id]): una sola vista = un solo dato, sin divergencia. Las tareas
  // sin planilla conservan su fila básica (`SheetBareSection`).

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
          <SeguimientoFilters desde={desde} hasta={hasta} schema={activeFallbackFilter} celula={effectiveCelula} grupo={grupoActivo && !isShipping ? grupoActivo.id : null} />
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

      {/* Zona dinámica: la seleccionada despliega su vista INLINE (sin
          badge de fuente, sin second click). Las células dependientes viven
          ACÁ — un nivel de jerarquía debajo del filtro (spec 2026-09).
          Planilla pura = fila de gestión (`TaskItem` bare: editar/archivar/
          eliminar, igual que las Supabase) + su agregada
          (`SheetAggregatedSection`, mismo `SeguimientoRangeReport` que
          plataforma), con o sin `sheetUrl` (la push-only no tiene hoja
          vinculada y su reporte sale de `task_sheet_rows`); mergeada = fila
          de gestión (su agregada ya es el reporte Supabase scoped). */}
      {!showEmpty && active ? (
        <div className="space-y-4">
          {/* Shipping: sin células dependientes (vista unificada) */}
          {isShipping ? null : (
          <Suspense fallback={<CelulaTabsSkeleton />}>
            <DependentCelulasSection
              basePath="/seguimiento"
              celulas={celulas}
              ownCelula={ownCelula}
              celula={grupoActivo ? null : celula}
              globalMembers={globalMembers}
              sheetsPure={sheetsPure}
              sheetLinks={sheetLinksPromise}
              scopedData={scopedDataPromise}
              desde={desde}
              hasta={hasta}
              schemaParam={schemaParam}
              activeFallback={activeFallbackFilter}
              taskGroups={taskGroups}
              grupoActivoId={grupoActivo && !isShipping ? grupoActivo.id : null}
            />
          </Suspense>
          )}
          {active.kind === "sheets" ? (
            <div key={active.key} className="space-y-4">
              {/* Fila de gestión (editar/archivar/eliminar): también para las
                  planillas sincronizadas, que antes solo mostraban la vista
                  agregada sin acciones — misma fila que usan las Supabase
                  (`SupabaseInitiativeRow`) y las tareas sin planilla. */}
              <Suspense fallback={<SheetDetailSkeleton />}>
                <SheetBareSection
                  task={active.task}
                  sheetLinks={sheetLinksPromise}
                  allMemberOptions={allMemberOptions}
                />
              </Suspense>
              {sheetsPure ? (
                <Suspense fallback={<SheetDetailSkeleton />}>
                  <SheetAggregatedSection
                    userId={userId}
                    taskId={active.task.id}
                    celula={effectiveCelula}
                    desde={desde}
                    hasta={hasta}
                    viewerCelula={ownCelula}
                    isShipping={isShippingTask(active.task)}
                    readRequest={readRequest}
                  />
                </Suspense>
              ) : null}
              {mergedTask ? (
                <Suspense fallback={<SheetDetailSkeleton />}>
                  <MergedSheetFallbackSection
                    userId={userId}
                    taskId={mergedTask.id}
                    celula={effectiveCelula}
                    desde={desde}
                    hasta={hasta}
                    viewerCelula={ownCelula}
                    isShipping={isShippingTask(mergedTask)}
                    readRequest={readRequest}
                    scopedData={scopedDataPromise}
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
            suppressEmpty={mergedTask !== null}
            celula={effectiveCelula}
            grupoPersonIds={isShipping ? null : grupoPersonIds}
            desde={desde}
            hasta={hasta}
            reportSchema={reportSchema}
            userId={userId}
            ownCelula={ownCelula}
            linkTargets={linkTargets}
            roster={globalMembers}
            readRequest={readRequest}
            scopedData={scopedDataPromise}
            shippingMode={isShipping}
            {...(supabaseToleranceSeconds !== undefined ? { supabaseToleranceSeconds } : null)}
          />
        </Suspense>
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
                <TaskItem key={task.id} task={task} members={allMemberOptions} archived linkToDetail={false} />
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
