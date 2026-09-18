import type { Metadata } from "next"
import Link from "next/link"
import { redirect } from "next/navigation"
import { CheckSquareIcon } from "lucide-react"

import { PageHeader } from "@/components/layout/page-header"
import {
  SeguimientoFilters,
  SeguimientoRangeReport,
} from "@/components/feature/seguimiento/seguimiento-view"
import { InitiativePills, type InitiativePillGroup, type PillEntry } from "@/components/feature/seguimiento/initiative-pills"
import { SupabaseInitiativeRow } from "@/components/feature/seguimiento/supabase-initiative-row"
import { TaskItem } from "@/components/feature/task-item"
import { TaskSheetDetail } from "@/components/feature/task-sheet-detail"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { AppleCard } from "@/components/feature/card"
import { requirePm } from "@/lib/auth-guard"
import { listUsersByRole } from "@/lib/db/repos/users-switch"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch"
import { listDeliveriesByRangeAndSchema, listInitiatives } from "@/lib/db/repos/initiatives-switch"
import { listCelulas } from "@/lib/db/repos/people-switch"
import { listTaskSheetMembers } from "@/lib/db/repos/task-sheets-switch"
import { getAllTasks } from "@/lib/services/tasks"
import { getTaskSheetView, isShippingTask, scopedSheetRangeDates } from "@/lib/services/task-sheets"
import { resolveDateRange } from "@/lib/domain/date"
import { dedupeDeliveries, mergeInitiativeNames, normalizeInitiativeName } from "@/lib/domain/seguimiento"
import type { Task } from "@/lib/domain"
import { getCelulaRangeReport, preloadRpcMatches } from "@/lib/services/seguimiento"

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

const BASE_PATH = "/pm/seguimiento"

/**
 * /pm/seguimiento (PM, solo lectura) — misma vista ÚNICA de Iniciativas que
 * /seguimiento (supervisor), sin acciones de escritura:
 *
 * TOP: rango desde/hasta (sin Actualizar de sync: el sync es solo
 * supervisor) + pills de iniciativas (?schema= siempre concreto) + pills de
 * célula DEPENDIENTES de la iniciativa a través de TODAS las células (scope
 * PM = cada equipo supervisor; default primera célula o ?celula=).
 *
 * La pill seleccionada despliega su detalle INLINE (TaskSheetDetail embebido
 * readOnly con su rango + Resumen + Por miembro, o SupabaseInitiativeRow
 * bare readOnly) + reporte de rango con nombres + usuarios, switches,
 * timelines y bucket sin vincular SIN formularios (readOnly: sin
 * link/register/refresh/delete/create, sin actions de supervisor).
 *
 * Server-first ?desde=?hasta=?schema=?celula= compat con /seguimiento
 * (?fecha= legacy vale como alias, ?q= eliminado), sin nuevas deps ni
 * cambios de dominio.
 */
export default async function PmSeguimientoPage({ searchParams }: Props) {
  const userId = await requirePm()

  const params = await searchParams
  const { desde, hasta } = resolveDateRange(params)

  const registered = await listInitiatives()

  // PM scope = TODAS las células (cada equipo supervisor). Sin célula propia:
  // default primera de la lista o null.
  const celulas = await listCelulas()
  const celula = params.celula && celulas.includes(params.celula) ? params.celula : (celulas[0] ?? null)

  // Misma fuente que /seguimiento (solo lectura: sin archived, sin edición —
  // los members igual se pasan al TaskItem bare readOnly por su prop requerida).
  const [tasks, globalMembers, pmUsers] = await Promise.all([
    getAllTasks(),
    listMembersGlobalWithPerson(),
    listUsersByRole("pm"),
  ])
  const activeTasks = tasks.filter((task) => !task.archivedAt)
  // Excluir los members de la PM (igual que /seguimiento).
  const pmUserIds = new Set(pmUsers.map((pm) => pm.id))

  const allMemberOptions: MemberOption[] = globalMembers
    .filter((member) => !pmUserIds.has(member.userId))
    .map((member) => ({ id: member.id, name: member.displayName ?? member.name }))

  // Links de planilla por tarea (para las células dependientes de Sheets puras
  // + el detalle embebido). Sin elapsed summaries (solo display read-only).
  // En PARALELO como /seguimiento (el loop serial con awaits era un N+1 que
  // bloqueaba el primer paint con una query por tarea).
  const sheetLinks = new Map<string, Awaited<ReturnType<typeof listTaskSheetMembers>>>()
  await Promise.all(
    activeTasks
      .filter((task) => task.sheetUrl)
      .map(async (task) => {
        sheetLinks.set(task.id, await listTaskSheetMembers(task.id))
      }),
  )

  // Hrefs de pill: GET server-first que preserva rango/célula y fija
  // ?schema= (siempre concreto, nunca null — sin "Todas").
  function pillHref(filterValue: string): string {
    const detailParams = new URLSearchParams({ desde, hasta })
    detailParams.set("schema", filterValue)
    if (celula) detailParams.set("celula", celula)
    return `${BASE_PATH}?${detailParams.toString()}`
  }

  // Merge por nombre normalizado (Sheets primero, Supabase después):
  // mismo nombre en ambas → UNA entrada Sheets que captura el schemaId (igual
  // que /seguimiento; ver mergeInitiativeNames: distintas que normalizan
  // igual conservan su propia pill).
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

  const visible = [...byName.values()].sort((a, b) => b.sortMs - a.sortMs || a.name.localeCompare(b.name, "es"))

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

  const showEmpty = visible.length === 0

  if (!showEmpty && !selected) {
    const first = visible[0]
    const firstFilter =
      first.kind === "supabase" ? first.schemaId : (first.schemaId ?? first.task.id)
    redirect(pillHref(firstFilter))
  }

  const active = showEmpty ? undefined : (selected as UnifiedEntry)
  const reportSchema: string = active
    ? (active.schemaId ?? (active.kind === "sheets" ? active.task.id : ""))
    : ""
  const selectedKey = active?.key ?? null

  // Shipping (título "Shipping"): vista unificada sin células — se ignora
  // ?celula= (sin redirigir, solo no se aplica) y no se renderizan las pills
  // de célula. El detalle ya es roster global (path existente:
  // getTaskSheetView(viewer, id, null, {unscoped:true})).
  const isShipping = active !== undefined && active.kind === "sheets" && isShippingTask(active.task)
  const effectiveCelula = isShipping ? null : celula
  // Igual que /seguimiento: el reporte Supabase de una Sheets pura CON
  // detalle es vacío por diseño y solo pintaría la card "Sin movimiento"
  // debajo de datos reales.
  const hideSupabaseReport =
    active?.kind === "sheets" && !active.schemaId && Boolean(active.task.sheetUrl) ? true : false

  // PM solo lee células: sin célula (roster vacío) no hay reporte.
  const range =
    showEmpty || !active || !celula
      ? null
      : await getCelulaRangeReport(celula, desde, hasta, reportSchema)

  // Stats scoped SOLO de la seleccionada (para la fila Supabase + hasMovement).
  let detailTareas = 0
  let detailUltimaIso: string | null = null
  let hasMovementScoped = false
  let scopedDeliveries: Awaited<ReturnType<typeof listDeliveriesByRangeAndSchema>> = []
  if (active?.schemaId) {
    scopedDeliveries = await listDeliveriesByRangeAndSchema(desde, hasta, active.schemaId)
    const uniq = dedupeDeliveries(scopedDeliveries)
    detailTareas = uniq.length
    detailUltimaIso = null
    for (const row of uniq) {
      if (!detailUltimaIso || row.submitted_at > detailUltimaIso) detailUltimaIso = row.submitted_at
    }
    hasMovementScoped = scopedDeliveries.length > 0
  }

  function celulaHref(c: string): string {
    const detailParams = new URLSearchParams({ desde, hasta })
    if (schemaParam) detailParams.set("schema", schemaParam)
    else if (active) {
      const fallbackFilter =
        active.kind === "supabase" ? active.schemaId : (active.schemaId ?? active.task.id)
      detailParams.set("schema", fallbackFilter)
    }
    detailParams.set("celula", c)
    return `${BASE_PATH}?${detailParams.toString()}`
  }

  // Células DEPENDIENTES de la iniciativa a través de TODAS las células (sin
  // propia primero: la PM no tiene célula): con movimiento primero, resto
  // después; sin movimiento, todas.
  let dependentCelulas: string[] = []
  if (active) {
    if (active.kind === "sheets" && !active.schemaId) {
      const linked = sheetLinks.get(active.task.id) ?? []
      const withMovement = new Set<string>()
      for (const link of linked) {
        const owner = globalMembers.find((m) => m.id === link.memberId)
        if (owner?.celula) withMovement.add(owner.celula)
      }
      const ordered = [...withMovement].sort((a, b) => a.localeCompare(b, "es"))
      const rest = celulas.filter((c) => !withMovement.has(c))
      dependentCelulas = [...ordered, ...rest]
      if (dependentCelulas.length === 0) dependentCelulas = celulas
    } else {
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
      const ordered = [...withMovement].sort((a, b) => a.localeCompare(b, "es"))
      const rest = celulas.filter((c) => !withMovement.has(c))
      dependentCelulas = [...ordered, ...rest]
      if (dependentCelulas.length === 0) dependentCelulas = celulas
    }
  }

  // Detalle Sheets INLINE single-view embebido readOnly (mismas fechas +
  // Resumen + Por miembro que /seguimiento; objetivos ocultos en embebido así
  // que la PM no consulta goals: mismas props, cero queries extra). Misma
  // regla que /seguimiento: rango chico scoped a desde/hasta, rango grande =
  // path unscoped (si fuera siempre unscoped ignoraría el filtro general de
  // arriba; globalRoster es no-op para PM pero mantiene la paridad).
  let sheetDetail: Awaited<ReturnType<typeof getTaskSheetView>> | null = null
  if (active?.kind === "sheets" && active.task.sheetUrl) {
    const viewer = { id: userId, role: "pm" as const }
    sheetDetail =
      scopedSheetRangeDates(desde, hasta) !== null
        ? await getTaskSheetView(viewer, active.task.id, null, {
            desde,
            hasta,
            ...(isShipping ? { globalRoster: true } : {}),
          })
        : await getTaskSheetView(viewer, active.task.id, null, { unscoped: true })
  }

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader eyebrow="Seguimiento" title="Iniciativas" />

      {/* TOP (parent): rango (sin sync: solo supervisor), pills de
          iniciativas (solo nombres) y células dependientes. */}
      <AppleCard>
        <div className="space-y-4">
          <SeguimientoFilters
            desde={desde}
            hasta={hasta}
            schema={reportSchema}
            celula={celula}
            basePath={BASE_PATH}
            readOnly
          />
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
                  Todavía no hay iniciativas sincronizadas — pedile a un supervisor que registre la primera.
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
          (solo lectura, sin badge de fuente extra — igual que /seguimiento).
          Las células dependientes viven ACÁ — un nivel de jerarquía debajo
          de las pills (spec 2026-09). */}
      {active && !showEmpty ? (
        <div className="space-y-4">
          {/* Shipping: sin pills de célula (vista unificada) */}
          {!isShipping && dependentCelulas.length > 0 ? (
            <div className="rounded-2xl border border-foreground/10 bg-card p-3">
              <p className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                Células
              </p>
              <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Célula">
                {dependentCelulas.map((c) => {
                  const isActive = c === celula
                  return (
                    <Link
                      key={c}
                      href={celulaHref(c)}
                      role="tab"
                      aria-selected={isActive}
                      className={`rounded-full px-3 py-1 text-sm transition-colors ${
                        isActive
                          ? "bg-foreground font-medium text-background"
                          : "bg-foreground/5 text-muted-foreground hover:bg-foreground/10"
                      }`}
                    >
                      {c}
                    </Link>
                  )
                })}
              </div>
            </div>
          ) : null}
          {active.kind === "sheets" ? (
            <>
              {!sheetDetail ? (
                <TaskItem bare readOnly task={active.task} members={allMemberOptions} />
              ) : null}
              {sheetDetail ? (
                <TaskSheetDetail
                  key={`${active.task.id}|${desde}|${hasta}`}
                  task={sheetDetail.task}
                  members={sheetDetail.members}
                  stats={sheetDetail.stats}
                  elapsed={sheetDetail.elapsed}
                  gaps={sheetDetail.gaps}
                  gapDetails={sheetDetail.gapDetails}
                  intensity={sheetDetail.intensity}
                  goalViews={[]}
                  readOnly
                  defaultCelula={effectiveCelula}
                  desde={desde}
                  hasta={hasta}
                  celula={effectiveCelula}
                  hideOwnFilters
                  subtitle={`Seguimiento ${desde === hasta ? `del ${desde}` : `${desde} → ${hasta}`} · ${effectiveCelula ?? "sin célula"}`}
                />
              ) : null}
            </>
          ) : (
            <SupabaseInitiativeRow
              bare
              readOnly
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

      {range && !showEmpty && !hideSupabaseReport ? (
        <SeguimientoRangeReport
          range={range}
          hasMovement={hasMovementScoped}
          schema={reportSchema}
          celula={celula}
          ownCelula={null}
          linkTargets={[]}
          readOnly
          shippingMode={isShipping}
        />
      ) : null}
    </div>
  )
}
