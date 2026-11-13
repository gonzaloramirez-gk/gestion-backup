import type { Metadata } from "next"
import Link from "next/link"
import { redirect } from "next/navigation"
import { CheckSquareIcon } from "lucide-react"

import { PageHeader } from "@/components/layout/page-header"
import {
  SeguimientoFilters,
  SeguimientoRangeReport,
} from "@/components/feature/seguimiento/seguimiento-view"
import { InitiativeMultiFilter } from "@/components/feature/seguimiento/initiative-multifilter"
import type { InitiativePillGroup, PillEntry } from "@/components/feature/seguimiento/initiative-pills"
import { SupabaseInitiativeRow } from "@/components/feature/seguimiento/supabase-initiative-row"
import { TaskItem } from "@/components/feature/task-item"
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
import { getSeguimientoPrefs } from "@/lib/db/repos/seguimiento-prefs-switch"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch"
import { getInitiativeToleranceSeconds, listDeliveriesByRange, listDeliveriesByRangeAndSchema, listInitiatives } from "@/lib/db/repos/initiatives-switch"
import { listCelulas } from "@/lib/db/repos/people-switch"
import { listTaskSheetMembers } from "@/lib/db/repos/task-sheets-switch"
import { getAllTasks } from "@/lib/services/tasks"
import { getTaskSheetView, isShippingTask, scopedSheetRangeDates } from "@/lib/services/task-sheets"
import { getSheetRangeReport, getSheetGlobalDayHeaders } from "@/lib/services/sheet-range-report"
import { computeInitiativeDayHeader, computeSheetInitiativeDayHeader, headersFromDeliveries } from "@/lib/domain/initiative-day-header"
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
 * supervisor) + vista rápida de iniciativas (pills favoritas + "+ N más")
 * con filtrado single-select (?schema= con UN solo valor, siempre concreto)
 * + pills de célula DEPENDIENTES de la iniciativa a través de TODAS las
 * células (scope PM = cada equipo supervisor; default primera célula o
 * ?celula=).
 *
 * La seleccionada despliega SOLO su vista agregada INLINE (2026-09-24,
 * "una vista = un dato", paridad con /seguimiento): la planilla pura muestra
 * el MISMO `SeguimientoRangeReport` que plataforma (encabezado del día + Día en línea +
 * Focos + diálogo, readOnly) y la Supabase su fila bare readOnly + reporte.
 * El detalle embebido (`TaskSheetDetail`) YA NO se monta (vive solo en
 * /tasks/[id]): una sola vista = un solo número. SIN formularios (readOnly:
 * sin link/register/refresh/delete/create, sin actions de supervisor).
 *
 * URL explícita manda (no pisa prefs, vale fuera de favoritos con pill extra
 * seleccionada); sin ?schema= se selecciona la primera visible con redirect
 * a su ?schema= único. Server-first ?desde=?hasta=?schema=?celula= compat
 * con /seguimiento (?fecha= legacy vale como alias, ?q= eliminado), sin
 * nuevas deps ni cambios de dominio.
 */
export default async function PmSeguimientoPage({ searchParams }: Props) {
  const userId = await requirePm()

  const params = await searchParams
  const { desde, hasta } = resolveDateRange(params)

  const registered = await listInitiatives()
  // Paridad con /seguimiento (085): las archivadas de plataforma salen de
  // las pills (la PM es read-only y no las gestiona); el reporte sigue
  // mostrando el historial de las activas.
  const activeRegistered = registered.filter((initiative) => !initiative.archived_at)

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

  // Links de planilla por tarea (para las células dependientes de Sheets puras).
  // Sin elapsed summaries (solo display read-only).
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
  // ?schema= (siempre concreto y único, nunca null — sin "Todas").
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

  // Vista rápida + single-select (2026-09-23, paridad con /seguimiento):
  // ?schema= con UN solo valor (las comas NO se parten); URL explícita manda
  // sin pisar prefs (vale fuera de favoritos con pill extra seleccionada);
  // sin ?schema= se selecciona la primera visible con redirect; claves stale
  // se dropean en silencio.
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

  // Deep-link/histórico de una iniciativa ARCHIVADA (paridad con
  // /seguimiento): no entra a la lista de pills (las archivadas no se listan),
  // pero ?schema= la resuelve y el reporte la lee con includeArchived=true.
  const archivedBySchemaId = new Map<string, UnifiedEntry>()
  for (const initiative of registered) {
    if (!initiative.archived_at) continue
    const context = [initiative.team_owner, initiative.bu, initiative.track]
      .filter((part) => part && part.trim().length > 0)
      .join(" · ")
    archivedBySchemaId.set(initiative.schema_id, {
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

  const visible = [...byName.values()].sort((a, b) => b.sortMs - a.sortMs || a.name.localeCompare(b.name, "es"))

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

  const showEmpty = visible.length === 0

  function filterValueOf(entry: UnifiedEntry): string {
    return entry.kind === "supabase" ? entry.schemaId : (entry.schemaId ?? entry.task.id)
  }

  // Vista rápida (favoritos en orden del usuario): prefs si existen, si no
  // TODO el catálogo. Stale se dropea; si todo quedó stale, primera del catálogo.
  let visibleEntries: UnifiedEntry[] = []
  if (!showEmpty) {
    const stored = await getSeguimientoPrefs(userId)
    if (stored.length > 0) {
      const seen = new Set<string>()
      for (const value of stored) {
        const entry = resolveFilterValue(value)
        if (!entry || seen.has(entry.key)) continue
        seen.add(entry.key)
        visibleEntries.push(entry)
      }
    }
    if (visibleEntries.length === 0) visibleEntries = [...visible]
  }
  const visibleKeys = visibleEntries.map((entry) => entry.key)

  // Selección single: explícita si resuelve (aunque salga de los favoritos),
  // si no primera visible. Stale explícito y ausencia → redirect a la primera
  // visible (redirect-to-first sobre favoritos).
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

  const selectedKey = active?.key ?? null
  const activeFallbackFilter = active ? filterValueOf(active) : ""

  // reportSchema SIEMPRE concreto (nunca null): Sheets puras usan su task.id
  // como scope (scoped vacío); mergeadas y Supabase, su schema_id.
  const reportSchema: string = active
    ? (active.schemaId ?? (active.kind === "sheets" ? active.task.id : ""))
    : ""

  // Shipping: vista unificada sin células (paridad con /seguimiento).
  const isShipping = active !== undefined && active.kind === "sheets" && isShippingTask(active.task)
  const effectiveCelula = isShipping ? null : celula
  // Igual que /seguimiento: el reporte Supabase de una Sheets pura es vacío
  // por diseño y solo pintaría "Sin movimiento" (con o sin `sheetUrl`: una
  // planilla push-only también es Sheets pura).
  const sheetsPure = active?.kind === "sheets" && !active.schemaId ? true : false

  // Scoped con UNA query de rango + filtro en memoria (antes: 2 queries del
  // mismo scope — scoped + reporte interno). Matches una vez para
  // dependientes + preload del reporte.
  const hasSupabaseScope = Boolean(active?.schemaId)
  // Deep-link/histórico explícito de una iniciativa archivada: la lectura la
  // incluye; las vistas vivas la excluyen por default (misma regla que
  // /seguimiento, para mantener la paridad PM ↔ supervisor).
  const activeArchived = Boolean(
    active?.schemaId && registered.find((row) => row.schema_id === active.schemaId)?.archived_at,
  )
  const rangeDeliveries =
    showEmpty || !active || !hasSupabaseScope
      ? []
      : await listDeliveriesByRange(desde, hasta, { includeArchived: activeArchived })
  const scopedDeliveries = active?.schemaId
    ? rangeDeliveries.filter((d) => d.schema_id === active.schemaId)
    : []
  const hasMovementScoped = scopedDeliveries.length > 0
  // Mergeada (tarea Sheets + iniciativa Supabase del mismo nombre): el reporte
  // Supabase manda cuando tiene movimiento en el rango; sin él se oculta (no
  // pinta "Sin movimiento") y la planilla muestra su agregada (paridad con
  // /seguimiento, que lo resuelve en streaming vía fallback).
  const mergedSupabaseEmpty =
    active?.kind === "sheets" && Boolean(active?.schemaId) && scopedDeliveries.length === 0
  const hideSupabaseReport = sheetsPure || mergedSupabaseEmpty
  const scopedMatches =
    scopedDeliveries.length === 0
      ? new Map()
      : await preloadRpcMatches(
          scopedDeliveries.map((d) => ({ rpcUsername: d.rpc_username, rpcFullName: d.rpc_full_name })),
        )

  // PM solo lee células: sin célula (roster vacío) no hay reporte. Con el
  // scope ya cargado se pasa como preload (cero re-fetch). La tolerancia
  // propia de la iniciativa (085) viaja en el preload (1 resolución, 0 por día).
  const supabaseToleranceSeconds = active?.schemaId
    ? await getInitiativeToleranceSeconds(active.schemaId)
    : undefined
  const range =
    showEmpty || !active || !celula || hideSupabaseReport
      ? null
      : await getCelulaRangeReport(celula, desde, hasta, reportSchema, {
          roster: globalMembers,
          deliveries: scopedDeliveries,
          matches: scopedMatches,
          rangeDeliveries,
          ...(supabaseToleranceSeconds !== undefined ? { supabaseToleranceSeconds } : null),
        })

  // Encabezado del día (decisión 2026-09, paridad con /seguimiento):
  // promedio DEL DÍA EN VISTA con TODOS los usuarios del día (sin filtro de
  // célula), derivado de las entregas scoped YA cargadas (0 agregación
  // histórica, 0 queries nuevas).
  const dayHeaders = Object.fromEntries(
    headersFromDeliveries(scopedDeliveries, scopedMatches, supabaseToleranceSeconds),
  )

  // Stats por iniciativa para las filas Supabase (en memoria, sin queries).
  function scopedStatsOf(schemaId: string): { tareas: number; ultimaIso: string | null } {
    const mine = scopedDeliveries.filter((d) => d.schema_id === schemaId)
    const uniq = dedupeDeliveries(mine)
    let ultima: string | null = null
    for (const row of uniq) {
      if (!ultima || row.submitted_at > ultima) ultima = row.submitted_at
    }
    return { tareas: uniq.length, ultimaIso: ultima }
  }
  const activeSupabaseStats =
    active?.kind === "supabase" ? scopedStatsOf(active.schemaId) : null

  function celulaHref(c: string): string {
    const detailParams = new URLSearchParams({ desde, hasta })
    if (schemaParam) detailParams.set("schema", schemaParam)
    else if (activeFallbackFilter) detailParams.set("schema", activeFallbackFilter)
    detailParams.set("celula", c)
    return `${BASE_PATH}?${detailParams.toString()}`
  }

  // Células DEPENDIENTES de la iniciativa a través de TODAS las células
  // (sin propia primero: la PM no tiene célula): con movimiento primero,
  // resto después; sin movimiento, todas.
  let dependentCelulas: string[] = []
  if (!showEmpty && active) {
    if (sheetsPure) {
      const linked = active.kind === "sheets" ? (sheetLinks.get(active.task.id) ?? []) : []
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
      const ordered = [...withMovement].sort((a, b) => a.localeCompare(b, "es"))
      const rest = celulas.filter((c) => !withMovement.has(c))
      dependentCelulas = [...ordered, ...rest]
      if (dependentCelulas.length === 0) dependentCelulas = celulas
    }
  }

  // Vista agregada de planilla pura en /pm/seguimiento (2026-09-24, "una
  // vista = un dato", paridad con /seguimiento): MISMO `SeguimientoRangeReport`
  // que plataforma (encabezado del día + Día en línea + Focos + diálogo,
  // readOnly), construido desde `getTaskSheetView` + `getSheetRangeReport` con el rango y
  // la célula del padre. El detalle embebido (`TaskSheetDetail`) YA NO se
  // monta (vive solo en /tasks/[id]). Misma regla que /seguimiento: rango
  // chico scoped a desde/hasta + célula efectiva, rango grande = unscoped
  // (sin filas scoped la agregada queda vacía). Con o SIN `sheetUrl`: una
  // planilla push-only (sin hoja vinculada) también muestra su reporte. Las
  // mergeadas CON movimiento Supabase lo omiten (su agregada ya es el reporte
  // Supabase scoped); SIN movimiento muestran la planilla (fallback).
  const activeSheetTask =
    active?.kind === "sheets" && (!active.schemaId || mergedSupabaseEmpty) ? active.task : null
  const viewer = { id: userId, role: "pm" as const }
  let sheetRange: Awaited<ReturnType<typeof getSheetRangeReport>> = null
  let sheetPauseTolerance: number | undefined = undefined
  if (activeSheetTask) {
    const sheetDetail =
      scopedSheetRangeDates(desde, hasta) !== null
        ? await getTaskSheetView(viewer, activeSheetTask.id, effectiveCelula, {
            desde,
            hasta,
            ...(isShippingTask(activeSheetTask) ? { globalRoster: true } : {}),
          })
        : await getTaskSheetView(viewer, activeSheetTask.id, null, { unscoped: true })
    sheetRange = await getSheetRangeReport({ detail: sheetDetail, desde, hasta })
    if (sheetRange && sheetRange.days.length === 0) sheetRange = null
    sheetPauseTolerance = sheetDetail.task.maxGapToleranceSeconds
  }
  // Encabezado del día de planilla GLOBAL (2026-09-24, paridad con
  // /seguimiento): TODOS los usuarios de TODAS las células que trabajaron ese
  // día en la iniciativa, sin filtro de célula — UNA query extra acotada solo
  // para el header (`getSheetGlobalDayHeaders`). La vista (Día en línea,
  // Focos) SIGUE con la célula vista. Sin fetch global necesario o ante
  // fallo, fallback a la derivación scoped (la vista nunca rompe).
  const sheetGlobalReport =
    activeSheetTask && sheetRange
      ? await getSheetGlobalDayHeaders({
          viewer,
          taskId: activeSheetTask.id,
          desde,
          hasta,
          scopedCelula: effectiveCelula,
          ...(isShipping ? { isShipping: true as const } : null),
        })
      : null
  const sheetDayHeaders: Record<string, ReturnType<typeof computeInitiativeDayHeader>> =
    sheetGlobalReport?.headers ??
    Object.fromEntries((sheetRange?.days ?? []).map((day) => [day.artDate, computeSheetInitiativeDayHeader(day)]))

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader eyebrow="Seguimiento" title="Iniciativas" />

      {/* TOP (parent): rango (sin sync: solo supervisor), vista rápida de
          iniciativas (pills favoritas + "+ N más", ?schema= single) y
          células dependientes. */}
      <AppleCard>
        <div className="space-y-4">
          <SeguimientoFilters
            desde={desde}
            hasta={hasta}
            schema={activeFallbackFilter}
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
            <InitiativeMultiFilter
              groups={pillGroups}
              visibleKeys={visibleKeys}
              selectedKey={selectedKey}
            />
          )}
        </div>
      </AppleCard>

      {/* Zona dinámica: la seleccionada despliega SOLO su vista agregada
          INLINE (solo lectura, sin badge de fuente extra — igual que
          /seguimiento). Las células dependientes viven ACÁ — un nivel de
          jerarquía debajo del filtro (spec 2026-09). */}
      {!showEmpty && active ? (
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
            <div key={active.key} className="space-y-4">
              {!active.task.sheetUrl ? (
                <TaskItem bare readOnly task={active.task} members={allMemberOptions} />
              ) : null}
              {sheetRange ? (
                <SeguimientoRangeReport
                  range={sheetRange}
                  hasMovement
                  schema={active.task.id}
                  celula={effectiveCelula}
                  ownCelula={null}
                  linkTargets={[]}
                  readOnly
                  {...(sheetPauseTolerance !== undefined ? { pauseToleranceSeconds: sheetPauseTolerance } : null)}
                  shippingMode={isShipping}
                  disableDrilldown
                  initiativeTitle={active.task.title}
                  dayHeaders={sheetDayHeaders}
                  {...(sheetGlobalReport?.hourlyTasks ? { hourlyTasks: sheetGlobalReport.hourlyTasks } : null)}
                />
              ) : null}
            </div>
          ) : activeSupabaseStats ? (
            <SupabaseInitiativeRow
              key={active.key}
              bare
              readOnly
              schemaId={active.schemaId}
              name={active.name}
              href={active.href}
              tareasHoy={activeSupabaseStats.tareas}
              periodoLabel={desde === hasta ? "hoy" : "en el rango"}
              ultimaIso={activeSupabaseStats.ultimaIso}
              context={active.context}
              maxGapToleranceSeconds={
                activeRegistered.find((row) => row.schema_id === active.schemaId)?.max_gap_tolerance_seconds
              }
            />
          ) : null}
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
          dayHeaders={dayHeaders}
          {...(supabaseToleranceSeconds !== undefined ? { pauseToleranceSeconds: supabaseToleranceSeconds } : null)}
        />
      ) : null}
    </div>
  )
}
