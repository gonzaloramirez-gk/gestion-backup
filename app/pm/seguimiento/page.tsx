import type { Metadata } from "next"
import Link from "next/link"
import { redirect } from "next/navigation"
import { CheckSquareIcon } from "lucide-react"

import { PageHeader } from "@/components/layout/page-header"
import {
  SeguimientoFilters,
  SeguimientoReport,
} from "@/components/feature/seguimiento/seguimiento-view"
import { InitiativePills, type PillEntry } from "@/components/feature/seguimiento/initiative-pills"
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
import { listUsersByRole } from "@/lib/db/repos/users"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members"
import { listDeliveriesByDateAndSchema, listInitiatives } from "@/lib/db/repos/initiatives"
import { listCelulas } from "@/lib/db/repos/people"
import { listTaskSheetMembers } from "@/lib/db/repos/task-sheets"
import { getAllTasks } from "@/lib/services/tasks"
import { getTaskSheetView } from "@/lib/services/task-sheets"
import { isISODate, todayISO } from "@/lib/domain/date"
import { dedupeDeliveries } from "@/lib/domain/seguimiento"
import type { Task } from "@/lib/domain"
import { getCelulaDailyReport, preloadRpcMatches } from "@/lib/services/seguimiento"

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

const BASE_PATH = "/pm/seguimiento"

/**
 * /pm/seguimiento (PM, solo lectura) — misma vista ÚNICA de Iniciativas que
 * /seguimiento (supervisor), sin acciones de escritura:
 *
 * TOP: date picker + "Buscar iniciativa…" (sin Actualizar: el sync es solo
 * supervisor) + pills de iniciativas (?schema= siempre concreto) + pills de
 * célula DEPENDIENTES de la iniciativa a través de TODAS las células (scope
 * PM = cada equipo supervisor; default primera célula o ?celula=).
 *
 * La pill seleccionada despliega su detalle INLINE (TaskSheetDetail embebido
 * readOnly con sus fechas + Resumen + Por miembro, o SupabaseInitiativeRow
 * bare readOnly) + reporte diario con nombres + usuarios, switches, timelines
 * y bucket sin vincular SIN formularios (readOnly: sin link/register/refresh/
 * delete/create, sin actions de supervisor).
 *
 * Server-first ?fecha=?schema=?celula=?q= compat con /seguimiento, sin nuevas
 * deps ni cambios de dominio.
 */
export default async function PmSeguimientoPage({ searchParams }: Props) {
  const userId = await requirePm()

  const params = await searchParams
  const fecha = params.fecha && isISODate(params.fecha) ? params.fecha : todayISO()
  const q = (params.q ?? "").trim()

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
  const sheetLinks = new Map<string, Awaited<ReturnType<typeof listTaskSheetMembers>>>()
  for (const task of activeTasks) {
    if (task.sheetUrl) {
      sheetLinks.set(task.id, await listTaskSheetMembers(task.id))
    }
  }

  // Hrefs de pill: GET server-first que preserva fecha/célula/búsqueda y
  // fija ?schema= (siempre concreto, nunca null — sin "Todas").
  function pillHref(filterValue: string): string {
    const detailParams = new URLSearchParams({ fecha })
    detailParams.set("schema", filterValue)
    if (celula) detailParams.set("celula", celula)
    if (q) detailParams.set("q", q)
    return `${BASE_PATH}?${detailParams.toString()}`
  }

  // Merge: Sheets primero, Supabase después; mismo nombre normalizado en
  // ambas → UNA entrada Sheets que captura el schemaId.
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

  const normalizedQ = normalizeName(q)
  const visible = [...byName.values()]
    .filter((entry) => !normalizedQ || normalizeName(entry.name).includes(normalizedQ))
    .sort((a, b) => b.sortMs - a.sortMs || a.name.localeCompare(b.name, "es"))

  const pillEntries: PillEntry[] = visible.map((entry) => ({
    key: entry.key,
    name: entry.name,
    href: pillHref(entry.kind === "supabase" ? entry.schemaId : (entry.schemaId ?? entry.task.id)),
  }))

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

  // PM solo lee células: sin célula (roster vacío) no hay reporte.
  const report =
    showEmpty || !active || !celula
      ? null
      : await getCelulaDailyReport(celula, fecha, reportSchema)

  // Stats scoped SOLO de la seleccionada (para la fila Supabase + hasMovement).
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

  function celulaHref(c: string): string {
    const detailParams = new URLSearchParams({ fecha })
    if (schemaParam) detailParams.set("schema", schemaParam)
    else if (active) {
      const fallbackFilter =
        active.kind === "supabase" ? active.schemaId : (active.schemaId ?? active.task.id)
      detailParams.set("schema", fallbackFilter)
    }
    detailParams.set("celula", c)
    if (q) detailParams.set("q", q)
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
  // que la PM no consulta goals: mismas props, cero queries extra).
  let sheetDetail: Awaited<ReturnType<typeof getTaskSheetView>> | null = null
  if (active?.kind === "sheets" && active.task.sheetUrl) {
    const viewer = { id: userId, role: "pm" as const }
    sheetDetail = await getTaskSheetView(viewer, active.task.id, null, { unscoped: true })
  }

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader eyebrow="Seguimiento" title="Iniciativas" />

      {/* TOP (parent): día + búsqueda (sin Actualizar: sync solo supervisor),
          pills de iniciativas (solo nombres) y células dependientes. */}
      <AppleCard>
        <div className="space-y-4">
          <SeguimientoFilters
            fecha={fecha}
            schema={reportSchema}
            celula={celula}
            q={q}
            basePath={BASE_PATH}
            readOnly
          />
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
                    : "Todavía no hay iniciativas sincronizadas — pedile a un supervisor que registre la primera."}
                </EmptyDescription>
              </EmptyContent>
            </Empty>
          ) : (
            <>
              <InitiativePills entries={pillEntries} selectedKey={selectedKey} />
              {dependentCelulas.length > 0 ? (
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
              ) : null}
            </>
          )}
        </div>
      </AppleCard>

      {/* Zona dinámica: la pill seleccionada despliega su detalle INLINE
          (solo lectura, sin badge de fuente extra — igual que /seguimiento). */}
      {active && !showEmpty ? (
        <div className="space-y-4">
          {active.kind === "sheets" ? (
            <>
              {!sheetDetail ? (
                <TaskItem bare readOnly task={active.task} members={allMemberOptions} />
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
                  goalViews={[]}
                  readOnly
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
              readOnly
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
          ownCelula={null}
          linkTargets={[]}
          readOnly
        />
      ) : null}
    </div>
  )
}
