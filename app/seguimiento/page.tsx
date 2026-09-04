import type { Metadata } from "next"
import Link from "next/link"
import { redirect } from "next/navigation"
import { CheckSquareIcon, ChevronDownIcon } from "lucide-react"

import { PageHeader } from "@/components/layout/page-header"
import {
  SeguimientoFilters,
  SeguimientoReport,
} from "@/components/feature/seguimiento/seguimiento-view"
import { InitiativePills, type PillEntry } from "@/components/feature/seguimiento/initiative-pills"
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
import { requireAuth } from "@/lib/auth-guard"
import { getUserById, listUsersByRole } from "@/lib/db/repos/users"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members"
import { listDeliveriesByDateAndSchema, listInitiatives } from "@/lib/db/repos/initiatives"
import { listCelulas } from "@/lib/db/repos/people"
import { getTaskElapsedSummary, listTaskSheetMembers } from "@/lib/db/repos/task-sheets"
import { getAllTasks, getArchivedTasks } from "@/lib/services/tasks"
import { getTaskGoalView, getTaskGoals, getTaskSheetView } from "@/lib/services/task-sheets"
import { getDataVersion } from "@/lib/db/repos/tasks"
import { isISODate, todayISO } from "@/lib/domain/date"
import { dedupeDeliveries } from "@/lib/domain/seguimiento"
import type { Task } from "@/lib/domain"
import {
  getCelulaDailyReport,
  getSupervisorDailyReport,
  preloadRpcMatches,
} from "@/lib/services/seguimiento"

export const metadata: Metadata = {
  title: "Seguimiento",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

type Props = {
  searchParams: Promise<{ fecha?: string; schema?: string; celula?: string; q?: string }>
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

/**
 * Normaliza para matcheo/búsqueda: minúsculas, sin tildes (NFD + rango de
 * diacríticos por code points), espacios colapsados.
 */
const DIACRITICS_RE = new RegExp("[\\u0300-\\u036f]", "g")

function normalizeName(value: string): string {
  return value
    .normalize("NFD")
    .replace(DIACRITICS_RE, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
}

/** ms para ordenar (updatedAt/start): ISO o fecha YYYY-MM-DD; inválido → 0. */
function sortMsOf(value: string | null | undefined): number {
  if (!value) return 0
  const ms = new Date(value.length === 10 ? `${value}T00:00:00` : value).getTime()
  return Number.isFinite(ms) ? ms : 0
}

/**
 * /seguimiento (supervisor) — vista ÚNICA de Iniciativas, parent =
 * Iniciativas:
 *
 * TOP: date picker + "Buscar iniciativa…" + pills (cada nombre, solo
 * nombres, sin "Todas") vía ?schema=<id|nombre> siempre concreto. Un click
 * = server render que despliega TODO el día de esa iniciativa: KPIs,
 * reporte diario, timelines y member dialog filtrados (reportSchema =
 * schema_id concreto, nunca null), MÁS las pills de célula DEPENDIENTES de
 * la iniciativa (debajo de las pills: propia primero + células con
 * movimiento en esa iniciativa). Sin segundo click, sin badge intermedio,
 * sin config separada. Sin ?schema= (ausente, "todas" legacy o desconocido)
 * → redirect (replace) a la primera pill preservando fecha/célula/búsqueda:
 * cero dead-ends y CERO fetch de reporte/KPIs/timelines en ese camino.
 *
 * La pill de Sheets despliega su detalle INLINE (misma getTaskSheetView que
 * /tasks/[id], en modo embebido hideOwnFilters: título compacto + Resumen
 * de tiempo + Por miembro del día ?fecha= y la ?celula= del padre, sin
 * filtros propios) en vez de linkear afuera — UN solo header, sin TaskItem
 * duplicando el nombre (las tareas sin planilla conservan su TaskItem bare
 * con acciones); la de Supabase, su fila (register/delete) con el reporte
 * ya filtrado debajo.
 * Una sola zona dinámica, misma vista.
 *
 * BOTTOM (último): formas de creación/config — "Nueva tarea" + registro
 * por ID + archivadas. Nada form-like arriba. Un solo search (filtra
 * pills), un solo Actualizar (scoped a la iniciativa seleccionada), un solo
 * header, un solo empty de iniciativas (sin iniciativas en absoluto).
 *
 * searchParams ?fecha=YYYY-MM-DD&schema=<id|nombre>&celula=<nombre>&q=<texto>:
 * fecha inválida → hoy; schema ausente/"todas"/desconocido → redirect a la
 * primera pill (la búsqueda ?q= filtra nombres de pills); celula desconocida
 * → la propia (default). Default = `user.celula`; sin célula propia →
 * primera de la lista o null. La propia va primera en las pills aunque quede
 * vacía. ?fecha=?celula=?q= compat kept.
 */
export default async function SeguimientoPage({ searchParams }: Props) {
  const userId = await requireAuth()
  const user = await getUserById(userId)
  if (!user || user.role !== "supervisor") redirect("/")

  const params = await searchParams
  const fecha = params.fecha && isISODate(params.fecha) ? params.fecha : todayISO()
  const q = (params.q ?? "").trim()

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

  const sheetLinks = new Map<string, Awaited<ReturnType<typeof listTaskSheetMembers>>>()
  const elapsedSummaries = new Map<string, number | null>()
  // Edit form options per task: own members ∪ already-linked (cross-celula
  // links stay visible/editable; supervisors may only ADD their own people).
  const memberOptionsByTask = new Map<string, MemberOption[]>()
  for (const task of activeTasks) {
    if (task.sheetUrl) {
      const links = await listTaskSheetMembers(task.id)
      sheetLinks.set(task.id, links)
      const memberIds = links.map((l) => l.memberId)
      const summary = await getTaskElapsedSummary(task.id, memberIds)
      elapsedSummaries.set(task.id, summary.avgElapsedSeconds)
      const options = new Map(allMemberOptions.map((o) => [o.id, o]))
      for (const link of links) {
        const linked = memberByNameId.get(link.memberId)
        if (linked && !options.has(linked.id)) options.set(linked.id, linked)
      }
      memberOptionsByTask.set(task.id, [...options.values()])
    }
  }

  // Hrefs de pill: GET server-first que preserva fecha/célula/búsqueda y
  // fija ?schema= (siempre concreto, nunca null — sin "Todas").
  function pillHref(filterValue: string): string {
    const detailParams = new URLSearchParams({ fecha })
    detailParams.set("schema", filterValue)
    if (celula) detailParams.set("celula", celula)
    if (q) detailParams.set("q", q)
    return `/seguimiento?${detailParams.toString()}`
  }

  // Merge: Sheets primero (conservan TaskItem + actions), Supabase después;
  // mismo nombre normalizado en ambas → UNA entrada Sheets que captura el
  // schemaId (la pill filtra el reporte igual que una Supabase pura).
  const byName = new Map<string, UnifiedEntry>()
  for (const task of activeTasks) {
    byName.set(normalizeName(task.title), {
      kind: "sheets",
      key: `sheets:${task.id}`,
      name: task.title,
      sortMs: sortMsOf(task.lastSyncedAt ?? task.createdAt),
      task,
      schemaId: null,
    })
  }
  for (const initiative of registered) {
    const normalized = normalizeName(initiative.name)
    const existing = byName.get(normalized)
    if (existing && existing.kind === "sheets") {
      existing.schemaId = initiative.schema_id
      continue
    }
    const context = [initiative.team_owner, initiative.bu, initiative.track]
      .filter((part) => part && part.trim().length > 0)
      .join(" · ")
    // Sin fetch global de stats: el orden usa updated/created y el detalle
    // (tareasHoy/ultima) se calcula scoped SOLO para la seleccionada.
    byName.set(normalized, {
      kind: "supabase",
      key: `supabase:${initiative.schema_id}`,
      name: initiative.name,
      sortMs: Math.max(sortMsOf(initiative.updated_at), sortMsOf(initiative.created_at)),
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
    [...byName.values()].find((entry) => normalizeName(entry.name) === normalizeName(schemaParam))

  // Las pills muestran TODO (solo filtra la búsqueda ?q=): la selección
  // ?schema= filtra el reporte + detalle, nunca la lista de pills. Se
  // calculan ANTES del reporte para poder redirigir sin fetch global.
  const normalizedQ = normalizeName(q)
  const visible = [...byName.values()]
    .filter((entry) => !normalizedQ || normalizeName(entry.name).includes(normalizedQ))
    .sort((a, b) => b.sortMs - a.sortMs || a.name.localeCompare(b.name, "es"))

  // Pills serializables: SOLO nombre + href (sin chips, sin metas, sin Todas).
  const pillEntries: PillEntry[] = visible.map((entry) => ({
    key: entry.key,
    name: entry.name,
    href: pillHref(entry.kind === "supabase" ? entry.schemaId : (entry.schemaId ?? entry.task.id)),
  }))

  // Un solo empty (sin iniciativas en absoluto o búsqueda sin resultados):
  // cero fetch de reporte/KPIs/timelines en ese camino.
  const showEmpty = visible.length === 0

  // Sin ?schema= válido → redirect (replace) a la primera pill preservando
  // fecha/célula/búsqueda. Cero dead-ends y CERO fetch de reporte en el
  // camino sin selección (el redirect lanza antes de cualquier query scoped).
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

  const report =
    showEmpty || !active
      ? null
      : celula
        ? await getCelulaDailyReport(celula, fecha, reportSchema)
        : await getSupervisorDailyReport(userId, fecha, reportSchema)

  // Stats scoped SOLO de la seleccionada (para la fila Supabase + hasMovement):
  // una query scoped, nunca global. Sheets puras: sin entregas (vacío).
  let detailTareasHoy = 0
  let detailUltimaIso: string | null = null
  let hasMovementScoped = false
  let scopedDeliveries: Awaited<ReturnType<typeof listDeliveriesByDateAndSchema>> = []
  if (active?.schemaId) {
    scopedDeliveries = await listDeliveriesByDateAndSchema(fecha, active.schemaId)
    const uniq = dedupeDeliveries(scopedDeliveries)
    detailTareasHoy = uniq.length
    detailUltimaIso = null
    for (const row of uniq) {
      if (!detailUltimaIso || row.submitted_at > detailUltimaIso) detailUltimaIso = row.submitted_at
    }
    hasMovementScoped = scopedDeliveries.length > 0
  }

  // Células DEPENDIENTES de la iniciativa (debajo de las pills, nunca fila
  // global): propia primero + células con movimiento en esa iniciativa ese
  // día. Preservan ?schema= (el valor original, para no perder selecciones
  // por nombre/task-id) + fecha/búsqueda. En empty no hay dependientes.
  function celulaHref(c: string): string {
    const detailParams = new URLSearchParams({ fecha })
    if (schemaParam) detailParams.set("schema", schemaParam)
    // En el camino recién redirigido schemaParam ya es concreto; si por
    // algún motivo llegara vacío con selección, se preserva la activa.
    else if (active) {
      const fallbackFilter =
        active.kind === "supabase" ? active.schemaId : (active.schemaId ?? active.task.id)
      detailParams.set("schema", fallbackFilter)
    }
    detailParams.set("celula", c)
    if (q) detailParams.set("q", q)
    return `/seguimiento?${detailParams.toString()}`
  }
  let dependentCelulas: string[] = []
  if (active) {
    if (active.kind === "sheets" && !active.schemaId) {
      // Sheets pura: movimiento = miembros vinculados a la planilla.
      const linked = sheetLinks.get(active.task.id) ?? []
      const withMovement = new Set<string>()
      for (const link of linked) {
        const owner = globalMembers.find((m) => m.id === link.memberId)
        if (owner?.celula) withMovement.add(owner.celula)
      }
      const rest = [...withMovement].filter((c) => c !== ownCelula).sort((a, b) => a.localeCompare(b, "es"))
      dependentCelulas = ownCelula ? [ownCelula, ...rest] : rest
      if (dependentCelulas.length === 0) dependentCelulas = celulas
    } else {
      // Supabase o mergeada: movimiento = entregas scoped del día matcheadas
      // a personas del roster global (mismo matching que el reporte; se
      // reutiliza scopedDeliveries, sin segunda query global).
      const matches = await preloadRpcMatches(
        scopedDeliveries.map((d) => ({ rpcUsername: d.rpc_username, rpcFullName: d.rpc_full_name })),
      )
      const matchedPersonIds = new Set<string>()
      for (const match of matches.values()) {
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
  // completa + goals): se despliega en la misma vista, sin link-out. El
  // TaskSheetDetail va en modo embebido (hideOwnFilters): consume ?fecha= y
  // ?celula= del padre — sin sus tabs, selects ni header de sync propios
  // (el Actualizar del padre ya es scoped a la iniciativa). Su título
  // compacto es el ÚNICO header (sin TaskItem bare duplicando el M6); las
  // tareas sin planilla conservan su TaskItem bare con acciones.
  let sheetDetail: Awaited<ReturnType<typeof getTaskSheetView>> | null = null
  let activeGoalViews: Awaited<ReturnType<typeof getTaskGoalView>>[] = []
  let archivedGoalViews: Awaited<ReturnType<typeof getTaskGoalView>>[] = []
  if (active?.kind === "sheets" && active.task.sheetUrl) {
    const viewer = { id: userId, role: "supervisor" as const }
    sheetDetail = await getTaskSheetView(viewer, active.task.id, null, { unscoped: true })
    const taskGoals = (await getTaskGoals(userId)).filter((g) => g.taskId === active.task.id)
    const views = await Promise.all(taskGoals.map((g) => getTaskGoalView(g)))
    activeGoalViews = views.filter((v) => v.goal.status === "active")
    archivedGoalViews = views
      .filter((v) => v.goal.status === "archived" && v.goal.endDate)
      .sort((a, b) => (b.goal.endDate ?? "").localeCompare(a.goal.endDate ?? ""))
  }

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

      {/* TOP (parent): día + búsqueda + Actualizar único, pills de
          iniciativas (solo nombres) y células dependientes. */}
      <AppleCard>
        <div className="space-y-4">
          <SeguimientoFilters fecha={fecha} schema={reportSchema} celula={celula} q={q} />
          {showEmpty ? (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <CheckSquareIcon />
                </EmptyMedia>
                <EmptyTitle>{normalizedQ ? `Sin resultados para "${q}"` : "Sin iniciativas"}</EmptyTitle>
              </EmptyHeader>
              <EmptyContent>
                <EmptyDescription>
                  {normalizedQ
                    ? "Probá con otro nombre — la búsqueda filtra las iniciativas."
                    : "Creá la primera tarea abajo — si le pegás una planilla, el sistema importa los conteos automáticamente."}
                </EmptyDescription>
              </EmptyContent>
            </Empty>
          ) : (
            <>
              <InitiativePills entries={pillEntries} selectedKey={selectedKey} />
              {dependentCelulas.length > 0 ? (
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
              ) : null}
            </>
          )}
        </div>
      </AppleCard>

      {/* Zona dinámica: la pill seleccionada despliega su detalle INLINE
          (sin badge de fuente, sin second click). */}
      {active && !showEmpty ? (
        <div className="space-y-4">
          {active.kind === "sheets" ? (
            <>
              {!sheetDetail ? (
                <TaskItem
                  bare
                  task={active.task}
                  members={memberOptionsByTask.get(active.task.id) ?? allMemberOptions}
                  taskSheetMembers={sheetLinks.get(active.task.id)}
                  avgElapsedSeconds={elapsedSummaries.get(active.task.id) ?? null}
                />
              ) : null}
              {sheetDetail ? (
                <TaskSheetDetail
                  task={sheetDetail.task}
                  members={sheetDetail.members}
                  stats={sheetDetail.stats}
                  elapsed={sheetDetail.elapsed}
                  gaps={sheetDetail.gaps}
                  gapDetails={sheetDetail.gapDetails}
                  taskWindows={sheetDetail.taskWindows}
                  goalViews={activeGoalViews}
                  archivedGoalViews={archivedGoalViews}
                  defaultCelula={celula}
                  fecha={fecha}
                  celula={celula}
                  hideOwnFilters
                  subtitle={`Seguimiento del ${fecha} · ${celula ?? "sin célula"}`}
                />
              ) : null}
            </>
          ) : (
            <SupabaseInitiativeRow
              bare
              schemaId={active.schemaId}
              name={active.name}
              href={active.href}
              tareasHoy={detailTareasHoy}
              ultimaIso={detailUltimaIso}
              context={active.context}
            />
          )}
        </div>
      ) : null}

      {report && !showEmpty ? (
        <SeguimientoReport
          report={report}
          hasMovement={hasMovementScoped}
          fecha={fecha}
          schema={reportSchema}
          celula={celula}
          ownCelula={ownCelula}
          linkTargets={linkTargets}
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
    </div>
  )
}
