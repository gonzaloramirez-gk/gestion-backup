import type { Metadata } from "next"
import Link from "next/link"
import { redirect } from "next/navigation"
import { Suspense } from "react"
import { CheckSquareIcon, ChevronDownIcon } from "lucide-react"

import { PageHeader } from "@/components/layout/page-header"
import {
  SeguimientoFilters,
  SeguimientoRangeReport,
} from "@/components/feature/seguimiento/seguimiento-view"
import { InitiativePills, type InitiativePillGroup, type PillEntry } from "@/components/feature/seguimiento/initiative-pills"
import { InitiativeActions } from "@/components/feature/seguimiento/initiative-actions"
import {
  RegisterInitiativeForm,
  SupabaseInitiativeRow,
} from "@/components/feature/seguimiento/supabase-initiative-row"
import { TaskForm } from "@/components/feature/task-form"
import { TaskItem } from "@/components/feature/task-item"
import { SyncWatcher } from "@/components/feature/sync-watcher"
import { TaskSheetDetail } from "@/components/feature/task-sheet-detail"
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
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members"
import { listDeliveriesByRange, listInitiatives } from "@/lib/db/repos/initiatives"
import type { InitiativeDeliveryRow } from "@/lib/db/schema"
import { listCelulas } from "@/lib/db/repos/people"
import { getTaskElapsedSummary, listTaskSheetMembers } from "@/lib/db/repos/task-sheets"
import { getAllTasks, getArchivedTasks } from "@/lib/services/tasks"
import { getTaskGoalView, getTaskGoals, getTaskSheetView } from "@/lib/services/task-sheets"
import { getDataVersion } from "@/lib/db/repos/tasks"
import { resolveDateRange } from "@/lib/domain/date"
import { dedupeDeliveries, mergeInitiativeNames, normalizeInitiativeName } from "@/lib/domain/seguimiento"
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
    }

/** ms para ordenar (updatedAt/start): ISO o fecha YYYY-MM-DD; inválido → 0. */
function sortMsOf(value: string | null | undefined): number {
  if (!value) return 0
  const ms = new Date(value.length === 10 ? `${value}T00:00:00` : value).getTime()
  return Number.isFinite(ms) ? ms : 0
}

function ReportSkeleton() {
  return (
    <div className="space-y-4" aria-hidden>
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
    <div className="space-y-4" aria-hidden>
      <Skeleton className="h-16 rounded-3xl" />
      <Skeleton className="h-96 rounded-3xl" />
    </div>
  )
}

/**
 * Reporte de rango en streaming: pills/filtros pintan primero y el reporte
 * (agregado del rango + un día por sección) llega después vía Suspense.
 * Recibe roster + scoped deliveries del rango + matches ya cargados por el
 * padre (fetch once, pass down): el reporte no re-queryea ni re-matchea.
 */
async function ReportSection({
  celula,
  desde,
  hasta,
  reportSchema,
  userId,
  hasMovement,
  ownCelula,
  linkTargets,
  preload,
}: {
  celula: string | null
  desde: string
  hasta: string
  reportSchema: string
  userId: string
  hasMovement: boolean
  ownCelula: string | null
  linkTargets: Array<{ personId: string; displayName: string; celula: string | null }>
  preload: CelulaReportPreload
}) {
  const range = celula
    ? await getCelulaRangeReport(celula, desde, hasta, reportSchema, preload)
    : await getSupervisorRangeReport(userId, desde, hasta, reportSchema, preload)
  return (
    <SeguimientoRangeReport
      range={range}
      hasMovement={hasMovement}
      schema={reportSchema}
      celula={celula}
      ownCelula={ownCelula}
      linkTargets={linkTargets}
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
}: {
  userId: string
  taskId: string
  celula: string | null
  desde: string
  hasta: string
  viewerCelula: string | null
}) {
  const viewer = { id: userId, role: "supervisor" as const }
  // Rango chico: cuenta días inclusivos (YYYY-MM-DD lexicográfico, guard 31).
  let rangeDays = 1
  {
    let cursor = desde
    let guard = 0
    rangeDays = 0
    while (cursor <= hasta && guard < 31) {
      rangeDays += 1
      const parts = cursor.split("-").map(Number)
      const d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + 1))
      cursor = d.toISOString().slice(0, 10)
      guard += 1
    }
    if (rangeDays === 0) rangeDays = 1
  }
  const useScoped = rangeDays <= 7
  const [sheetDetail, taskGoals] = await Promise.all([
    useScoped
      ? getTaskSheetView(viewer, taskId, celula, { desde, hasta })
      : getTaskSheetView(viewer, taskId, null, { unscoped: true }),
    getTaskGoals(userId),
  ])
  const views = await Promise.all(
    taskGoals.filter((g) => g.taskId === taskId).map((g) => getTaskGoalView(g)),
  )
  const activeGoalViews = views.filter((v) => v.goal.status === "active")
  const archivedGoalViews = views
    .filter((v) => v.goal.status === "archived" && v.goal.endDate)
    .sort((a, b) => (b.goal.endDate ?? "").localeCompare(a.goal.endDate ?? ""))
  return (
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
    />
  )
}

/**
 * /seguimiento (supervisor) — vista ÚNICA de Iniciativas, parent =
 * Iniciativas:
 *
 * TOP: rango desde/hasta + pills (cada nombre, solo nombres, sin "Todas")
 * vía ?schema=<id|nombre> siempre concreto. Un click = server render que
 * despliega TODO el rango de esa iniciativa: KPIs agregados, reporte por
 * día, timelines y member dialog filtrados (reportSchema = schema_id
 * concreto, nunca null), MÁS las pills de célula DEPENDIENTES de la
 * iniciativa (debajo de las pills: propia primero + células con movimiento
 * en esa iniciativa en el rango). Sin segundo click, sin badge intermedio,
 * sin config separada. Sin ?schema= (ausente, "todas" legacy o desconocido)
 * → redirect (replace) a la primera pill preservando rango/célula: cero
 * dead-ends y CERO fetch de reporte/KPIs/timelines en ese camino.
 *
 * La pill de Sheets despliega su detalle INLINE (misma getTaskSheetView que
 * /tasks/[id], en modo embebido hideOwnFilters: título compacto + Resumen
 * de tiempo + Por miembro del rango ?desde=/¿hasta= y la ?celula= del padre,
 * sin filtros propios) en vez de linkear afuera — UN solo header, sin TaskItem
 * duplicando el nombre (las tareas sin planilla conservan su TaskItem bare
 * con acciones); la de Supabase, su fila (register/delete) con el reporte
 * ya filtrado debajo.
 * Una sola zona dinámica, misma vista.
 *
 * BOTTOM (último): formas de creación/config — "Nueva tarea" + registro
 * por ID + archivadas. Nada form-like arriba. Un solo Actualizar (scoped a
 * la iniciativa seleccionada), un solo header, un solo empty de iniciativas
 * (sin iniciativas en absoluto).
 *
 * searchParams ?desde=YYYY-MM-DD&hasta=YYYY-MM-DD&schema=<id|nombre>&
 * celula=<nombre>: fechas inválidas → hoy (rango de un día); ?fecha= legacy
 * vale como alias (desde=hasta=fecha); schema ausente/"todas"/desconocido →
 * redirect a la primera pill; celula desconocida → la propia (default).
 * Default = `user.celula`; sin célula propia → primera de la lista o null.
 * La propia va primera en las pills aunque quede vacía. ?fecha=?celula=
 * compat kept (?q= eliminado: ya no hay búsqueda).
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

  // Links + elapsed de planilla: SOLO de la iniciativa activa (ver fetch
  // después de resolver `active`). Antes se traían de TODAS las planillas
  // en cada request (N × 2 queries) aunque la vista single-view solo los
  // consume para la pill seleccionada — ese era parte del congelamiento al
  // cambiar de célula/pill.

  // Hrefs de pill: GET server-first que preserva rango/célula y fija
  // ?schema= (siempre concreto, nunca null — sin "Todas").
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
    registered.map((initiative) => ({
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
    const initiative = registered[ref.index]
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
    })
  }

  // ?schema=<id|nombre> siempre concreto (compat: "todas" legacy,
  // ausente o desconocido → redirect a la primera pill, nunca Todas).
  const schemaParam = (params.schema ?? "").trim()
  const bySchemaId = new Map<string, UnifiedEntry>()
  const byTaskId = new Map<string, UnifiedEntry>()
  for (const entry of byName.values()) {
    if (entry.kind === "supabase") bySchemaId.set(entry.schemaId, entry)
    else {
      byTaskId.set(entry.task.id, entry)
      if (entry.schemaId) bySchemaId.set(entry.schemaId, entry)
    }
  }
  const selected: UnifiedEntry | undefined =
    bySchemaId.get(schemaParam) ??
    byTaskId.get(schemaParam) ??
    [...byName.values()].find((entry) => normalizeInitiativeName(entry.name) === normalizeInitiativeName(schemaParam))

  // Las pills muestran TODO: la selección ?schema= filtra el reporte +
  // detalle, nunca la lista de pills. Se calculan ANTES del reporte para
  // poder redirigir sin fetch global.
  const visible = [...byName.values()].sort((a, b) => b.sortMs - a.sortMs || a.name.localeCompare(b.name, "es"))

  // Pills serializables: SOLO nombre + href (sin chips, sin metas, sin Todas).
  const pillEntries: PillEntry[] = visible.map((entry) => ({
    key: entry.key,
    name: entry.name,
    href: pillHref(entry.kind === "supabase" ? entry.schemaId : (entry.schemaId ?? entry.task.id)),
  }))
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

  // Sin ?schema= válido → redirect (replace) a la primera pill preservando
  // rango/célula. Cero dead-ends y CERO fetch de reporte en el camino sin
  // selección (el redirect lanza antes de cualquier query scoped).
  if (!showEmpty && !selected) {
    const first = visible[0]
    const firstFilter =
      first.kind === "supabase" ? first.schemaId : (first.schemaId ?? first.task.id)
    redirect(pillHref(firstFilter))
  }

  // reportSchema SIEMPRE concreto (nunca null): las Sheets puras usan su
  // task.id como scope (scoped vacío, sin fetch global); las mergeadas y
  // Supabase usan su schema_id. En empty no hay reporte ("").
  const active = showEmpty ? undefined : (selected as UnifiedEntry)
  const reportSchema: string = active
    ? (active.schemaId ?? (active.kind === "sheets" ? active.task.id : ""))
    : ""
  const selectedKey = active?.key ?? null

  // Links + elapsed de la ÚNICA planilla que la vista consume (la activa):
  // links para células dependientes + options del form + badge de tiempo del
  // TaskItem bare. En pill Supabase o empty no se pega ningún fetch extra.
  const activeTaskId = active?.kind === "sheets" ? active.task.id : null
  let activeSheetLinks: Awaited<ReturnType<typeof listTaskSheetMembers>> = []
  let activeAvgElapsed: number | null = null
  let activeMemberOptions: MemberOption[] = allMemberOptions
  if (activeTaskId) {
    activeSheetLinks = await listTaskSheetMembers(activeTaskId)
    // Edit form options: own members ∪ already-linked (cross-celula links
    // stay visible/editable; supervisors may only ADD their own people).
    const options = new Map(allMemberOptions.map((o) => [o.id, o]))
    for (const link of activeSheetLinks) {
      const linked = memberByNameId.get(link.memberId)
      if (linked && !options.has(linked.id)) options.set(linked.id, linked)
    }
    activeMemberOptions = [...options.values()]
    const summary = await getTaskElapsedSummary(
      activeTaskId,
      activeSheetLinks.map((link) => link.memberId),
    )
    activeAvgElapsed = summary.avgElapsedSeconds
  }

  // El reporte de rango se resuelve dentro de <ReportSection> (Suspense):
  // pills/filtros pintan primero y el reporte (agregado + días con
  // movimiento) llega después. Acá solo se carga lo scoped liviano que el
  // reporte reutiliza vía preload (fetch once, pass down).
  //
  // Stats scoped SOLO de la seleccionada (para la fila Supabase + hasMovement):
  // UNA query del rango (completa) + filtro en memoria: el reporte reutiliza
  // la misma (`rangeDeliveries`) para la cobertura externa sin repetir
  // `listDeliveriesByRange` (M6 2026-09-16: 3 queries de rango → 1).
  let detailTareas = 0
  let detailUltimaIso: string | null = null
  let hasMovementScoped = false
  let scopedDeliveries: InitiativeDeliveryRow[] = []
  let rangeDeliveries: InitiativeDeliveryRow[] = []
  if (active && !showEmpty) {
    rangeDeliveries = await listDeliveriesByRange(desde, hasta)
    scopedDeliveries = active.schemaId ? rangeDeliveries.filter((d) => d.schema_id === active.schemaId) : []
    const uniq = dedupeDeliveries(scopedDeliveries)
    detailTareas = uniq.length
    detailUltimaIso = null
    for (const row of uniq) {
      if (!detailUltimaIso || row.submitted_at > detailUltimaIso) detailUltimaIso = row.submitted_at
    }
    hasMovementScoped = scopedDeliveries.length > 0
  }
  // Matches scoped UNA vez: células dependientes + reporte vía preload (sin
  // el doble preloadRpcMatches sobre el mismo set; vacío → sin queries).
  const scopedMatches: Map<string, RpcMatch> = await preloadRpcMatches(
    scopedDeliveries.map((d) => ({ rpcUsername: d.rpc_username, rpcFullName: d.rpc_full_name })),
  )

  // Células DEPENDIENTES de la iniciativa (debajo de las pills, nunca fila
  // global): propia primero + células con movimiento en esa iniciativa en el
  // rango. Preservan ?schema= (el valor original, para no perder selecciones
  // por nombre/task-id) + rango. En empty no hay dependientes.
  function celulaHref(c: string): string {
    const detailParams = new URLSearchParams({ desde, hasta })
    if (schemaParam) detailParams.set("schema", schemaParam)
    // En el camino recién redirigido schemaParam ya es concreto; si por
    // algún motivo llegara vacío con selección, se preserva la activa.
    else if (active) {
      const fallbackFilter =
        active.kind === "supabase" ? active.schemaId : (active.schemaId ?? active.task.id)
      detailParams.set("schema", fallbackFilter)
    }
    detailParams.set("celula", c)
    return `/seguimiento?${detailParams.toString()}`
  }
  let dependentCelulas: string[] = []
  if (active) {
    if (active.kind === "sheets" && !active.schemaId) {
      // Sheets pura: movimiento = miembros vinculados a la planilla.
      const linked = activeSheetLinks
      const withMovement = new Set<string>()
      for (const link of linked) {
        const owner = globalMembers.find((m) => m.id === link.memberId)
        if (owner?.celula) withMovement.add(owner.celula)
      }
      const rest = [...withMovement].filter((c) => c !== ownCelula).sort((a, b) => a.localeCompare(b, "es"))
      dependentCelulas = ownCelula ? [ownCelula, ...rest] : rest
      if (dependentCelulas.length === 0) dependentCelulas = celulas
    } else {
      // Supabase o mergeada: movimiento = entregas scoped del rango
      // matcheadas a personas del roster global (mismo matching que el
      // reporte; se reutiliza scopedMatches, sin segunda query ni segundo
      // preload).
      const matchedPersonIds = new Set<string>()
      for (const match of scopedMatches.values()) {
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
  }

  // Detalle Sheets INLINE single-view (misma fuente que /tasks/[id]: vista
  // completa + goals) dentro de <SheetDetailSection> (Suspense): el
  // TaskSheetDetail va en modo embebido (hideOwnFilters) y consume el rango
  // ?desde=/¿hasta= y ?celula= del padre. Su título compacto es el ÚNICO
  // header (sin TaskItem bare duplicando el M6); las tareas sin planilla
  // conservan su TaskItem bare con acciones (render directo, sin fetch pesado).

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

      {/* TOP (parent): rango + Actualizar único, pills de iniciativas
          (solo nombres) y células dependientes. */}
      <AppleCard>
        <div className="space-y-4">
          <SeguimientoFilters desde={desde} hasta={hasta} schema={reportSchema} celula={celula} />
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
            <>
              <InitiativePills groups={pillGroups} selectedKey={selectedKey} />
            </>
          )}
        </div>
      </AppleCard>

      {/* Zona dinámica: la pill seleccionada despliega su detalle INLINE
          (sin badge de fuente, sin second click). Las células dependientes
          viven ACÁ — un nivel de jerarquía debajo de las pills — como
          sección propia de la iniciativa seleccionada (spec 2026-09).
          Barra de acciones de la iniciativa sheets seleccionada: Editar +
          Archivar (corta el sync del worker) con la MISMA lógica del listado. */}
      {active && !showEmpty ? (
        <div className="space-y-4">
          {dependentCelulas.length > 0 ? (
            <div className="rounded-2xl border border-foreground/10 bg-card p-3">
              <p className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                Células
              </p>
              <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Célula">
                {dependentCelulas.map((c) => {
                  const own = c === ownCelula
                  const active = c === celula
                  return (
                    <Link
                      key={c}
                      href={celulaHref(c)}
                      role="tab"
                      aria-selected={active}
                      className={`rounded-full px-3 py-1 text-sm transition-colors ${
                        active
                          ? "bg-foreground font-medium text-background"
                          : own
                            ? "bg-foreground/10 font-medium text-foreground hover:bg-foreground/15"
                            : "bg-foreground/5 text-muted-foreground hover:bg-foreground/10"
                      }`}
                    >
                      {own ? `Mi célula (${c})` : c}
                    </Link>
                  )
                })}
              </div>
            </div>
          ) : null}
          {active.kind === "sheets" ? (
            active.task.sheetUrl ? (
              <>
                <InitiativeActions
                  task={active.task}
                  members={activeMemberOptions}
                  taskSheetMembers={activeSheetLinks}
                />
                <Suspense fallback={<SheetDetailSkeleton />}>
                  <SheetDetailSection
                    userId={userId}
                    taskId={active.task.id}
                    celula={celula}
                    desde={desde}
                    hasta={hasta}
                    viewerCelula={ownCelula}
                  />
                </Suspense>
              </>
            ) : (
              <TaskItem
                bare
                task={active.task}
                members={activeMemberOptions}
                taskSheetMembers={activeSheetLinks}
                avgElapsedSeconds={activeAvgElapsed}
              />
            )
          ) : (
            <SupabaseInitiativeRow
              bare
              schemaId={active.schemaId}
              name={active.name}
              href={active.href}
              tareasHoy={detailTareas}
              periodoLabel={desde === hasta ? "hoy" : "en el rango"}
              ultimaIso={detailUltimaIso}
              context={active.context}
            />
          )}
        </div>
      ) : null}

      {active && !showEmpty ? (
        <Suspense fallback={<ReportSkeleton />}>
          <ReportSection
            celula={celula}
            desde={desde}
            hasta={hasta}
            reportSchema={reportSchema}
            userId={userId}
            hasMovement={hasMovementScoped}
            ownCelula={ownCelula}
            linkTargets={linkTargets}
            preload={{ roster: globalMembers, deliveries: scopedDeliveries, matches: scopedMatches, rangeDeliveries }}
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
                <TaskItem key={task.id} task={task} members={allMemberOptions} archived />
              ))}
            </ul>
          </details>
        </AppleCard>
      ) : null}
    </div>
  )
}
