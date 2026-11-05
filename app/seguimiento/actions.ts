"use server"

/**
 * Actions de /seguimiento (superficie mínima):
 * - refreshSeguimientoAction: sincroniza contra la RPC SOLO la iniciativa
 *   seleccionada (`schema` siempre concreto — sin rama global) y revalida
 *   la ruta.
 * - registerInitiativeAction: registra una iniciativa por schema_id (uuid) y
 *   trae sus entregas en un paso (solo supervisor).
 * - deleteInitiativeAction: borra catálogo + deliveries (limpieza de test,
 *   solo supervisor).
 * - updateSupabaseInitiativeAction: edita el máximo tolerable de una
 *   iniciativa de plataforma (085, solo supervisor).
 * - archiveSupabaseInitiativeAction/unarchiveSupabaseInitiativeAction:
 *   archiva/desarchiva una iniciativa de plataforma con flag reversible
 *   (085, sin DELETE — espejo de las planillas; solo supervisor).
 * - linkRpcUserAction/unlinkRpcUserAction: vínculo manual rpc_username →
 *   persona desde la card "Sin vincular" (solo supervisor; no pisa
 *   people.google_email, solo rpc_person_links) + revalida la ruta.
 * - getMemberDayDeliveriesAction: drill-down on-demand de las tareas del día
 *   de un miembro (scope: iniciativa concreta + roster global auditable,
 *   sino "No autorizado").
 * - getMemberDayDetailAction: el mismo drill-down en UNA sola ida y vuelta
 *   (filas + cobertura + timeline + ventanas/switches/exceso/audit/reuniones),
 *   que es lo que consume el modal de /seguimiento.
 *
 * Los syncs manuales (refresh/register) usan `windowOnly: true`: traen SOLO la
 * ventana ayer+hoy. El histórico ya vive en las tablas del tracker (daily,
 * proyección, métricas) y no se re-consulta a la RPC. Un backfill histórico
 * explícito queda como herramienta aparte, nunca como parte del sync normal.
 */
import { revalidatePath } from "next/cache"

import { requireAuth } from "@/lib/auth-guard"
import { deleteInitiative, getInitiative, updateInitiativeConfig } from "@/lib/db/repos/initiatives-switch"
import { getPersonById } from "@/lib/db/repos/people-switch"
import { deleteRpcPersonLink, normalizeRpcUsername, upsertRpcPersonLink } from "@/lib/db/repos/rpc-links-switch"
import { getUserById } from "@/lib/db/repos/users-switch"
import { assertMaxGapToleranceSeconds } from "@/lib/services/tasks"
import { isISODate } from "@/lib/domain/date"
import { normalizeInitiativeName } from "@/lib/domain/initiative-name"
import { getMemberDayDeliveries, getMemberDayExternalWork, getMemberDayTimeline } from "@/lib/services/seguimiento"
import {
  getBacheWindowsCore,
  type BacheAuditGapPiece,
  type BacheExcessWindow,
  type BacheMeetingWindow,
  type BacheSwitchWindow,
  type BacheViewer,
  type JustifiedBacheWindow,
} from "@/lib/actions/pm-dashboard-core"
import {
  isValidSchemaId,
  refreshGapStatsCoverage,
  syncInitiativeDeliveries,
} from "@/lib/services/supabase-sync"
import type { InitiativeDeliveryRow } from "@/lib/db/schema"
import type { DayTimeline, ExternalWorkInterval } from "@/lib/domain/seguimiento"

export type RefreshSeguimientoResult =
  | {
      ok: true
      synced: number
      upserted: number
      errors: Array<{ schemaId: string; name: string | null; error: string }>
    }
  | { ok: false; error: string }

/**
 * Actualizar: sincroniza la iniciativa seleccionada y revalida después. El
 * schema es SIEMPRE concreto (la page redirige a la primera pill sin
 * ?schema= y el botón no se renderiza en vacío): sin rama global, sin
 * "todas" legacy. Solo supervisor (igual que register/delete).
 */
export async function refreshSeguimientoAction(schemaId: string): Promise<RefreshSeguimientoResult> {
  try {
    await requireSupervisor()
  } catch (error) {
    if (error instanceof Error && error.message === "No autorizado") {
      return { ok: false, error: "No autorizado" }
    }
    throw error
  }
  const normalized = schemaId.trim()
  if (!isValidSchemaId(normalized)) {
    return { ok: false, error: "El ID de iniciativa no es un uuid válido" }
  }
  try {
    const touched = new Set<string>()
    const result = await syncInitiativeDeliveries(normalized, { windowOnly: true, touchedDates: touched })
    // Bache con rotación descontada al vuelo: el supervisor espera el número
    // correcto, no el del próximo tick.
    await refreshGapStatsCoverage(touched, { force: true })
    revalidatePath("/seguimiento")
    return { ok: true, synced: result.fetched, upserted: result.upserted, errors: [] }
  } catch (error) {
    revalidatePath("/seguimiento")
    return {
      ok: false,
      error: error instanceof Error ? error.message : "No se pudo sincronizar la iniciativa",
    }
  }
}

export type InitiativeActionResult =
  | { ok: true; data: { name: string; fetched: number; upserted: number } }
  | { ok: false; error: string }

/** Solo supervisor: redirige si no hay sesión; error si no es supervisor. */
async function requireSupervisor(): Promise<string> {
  const userId = await requireAuth()
  const user = await getUserById(userId)
  if (!user || user.role !== "supervisor") throw new Error("No autorizado")
  return userId
}

/**
 * Registra una iniciativa pegando su schema_id y trae sus entregas en un
 * paso (sync real contra la RPC). Revalida /seguimiento.
 */
export async function registerInitiativeAction(schemaId: string): Promise<InitiativeActionResult> {
  const normalized = schemaId.trim()
  if (!isValidSchemaId(normalized)) {
    return { ok: false, error: "El ID de iniciativa no es un uuid válido" }
  }
  try {
    await requireSupervisor()
  } catch (error) {
    if (error instanceof Error && error.message === "No autorizado") {
      return { ok: false, error: "No autorizado" }
    }
    throw error
  }
  try {
    const touched = new Set<string>()
    const result = await syncInitiativeDeliveries(normalized, { windowOnly: true, touchedDates: touched })
    await refreshGapStatsCoverage(touched, { force: true })
    revalidatePath("/seguimiento")
    return { ok: true, data: { name: result.name, fetched: result.fetched, upserted: result.upserted } }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "No se pudo sincronizar la iniciativa",
    }
  }
}

export type DeleteInitiativeResult = { ok: true } | { ok: false; error: string }

/**
 * Borra una iniciativa registrada y TODAS sus entregas (deliveries primero
 * por la FK, después el catálogo — ver deleteInitiative). Es para limpieza
 * de test: en uso real las iniciativas se ARCHIVAN (flag reversible, 085),
 * no se borran.
 */
export async function deleteInitiativeAction(schemaId: string): Promise<DeleteInitiativeResult> {
  const normalized = schemaId.trim()
  if (!isValidSchemaId(normalized)) {
    return { ok: false, error: "El ID de iniciativa no es un uuid válido" }
  }
  try {
    await requireSupervisor()
  } catch (error) {
    if (error instanceof Error && error.message === "No autorizado") {
      return { ok: false, error: "No autorizado" }
    }
    throw error
  }
  try {
    await deleteInitiative(normalized)
    revalidatePath("/seguimiento")
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "No se pudo eliminar la iniciativa",
    }
  }
}

export type UpdateSupabaseInitiativeResult =
  | { ok: true; data: { maxGapToleranceSeconds: number } }
  | { ok: false; error: string }

/**
 * Edita el máximo tolerable de UNA iniciativa de plataforma (085, solo
 * supervisor): la misma validación obligatoria que las planillas
 * (`assertMaxGapToleranceSeconds`, sin default silencioso). El cambio aplica
 * hacia adelante — el overview/diálogo/justify/clamp leen la tolerancia del
 * catálogo y los buckets persistidos (082) se reescriben en el próximo sync.
 */
export async function updateSupabaseInitiativeAction(
  schemaId: string,
  maxGapToleranceSeconds: number,
): Promise<UpdateSupabaseInitiativeResult> {
  const normalized = schemaId.trim()
  if (!isValidSchemaId(normalized)) {
    return { ok: false, error: "El ID de iniciativa no es un uuid válido" }
  }
  try {
    await requireSupervisor()
  } catch (error) {
    if (error instanceof Error && error.message === "No autorizado") {
      return { ok: false, error: "No autorizado" }
    }
    throw error
  }
  try {
    assertMaxGapToleranceSeconds(maxGapToleranceSeconds)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Máximo tolerable inválido." }
  }
  try {
    const updated = await updateInitiativeConfig(normalized, { maxGapToleranceSeconds })
    if (!updated) return { ok: false, error: "La iniciativa no existe." }
    revalidatePath("/seguimiento")
    return { ok: true, data: { maxGapToleranceSeconds: updated.max_gap_tolerance_seconds } }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "No se pudo actualizar la iniciativa",
    }
  }
}

export type RenameSupabaseInitiativeResult =
  | { ok: true; data: { name: string } }
  | { ok: false; error: string }

/**
 * Renombra UNA iniciativa de plataforma (solo supervisor). `initiatives.name`
 * es el nombre visible del catálogo; el sync lo conserva una vez creada la
 * iniciativa (`resolvedName` usa `catalog.name`), así que el cambio persiste.
 */
export async function renameSupabaseInitiativeAction(
  schemaId: string,
  name: string,
): Promise<RenameSupabaseInitiativeResult> {
  const normalized = schemaId.trim()
  if (!isValidSchemaId(normalized)) {
    return { ok: false, error: "El ID de iniciativa no es un uuid válido" }
  }
  try {
    await requireSupervisor()
  } catch (error) {
    if (error instanceof Error && error.message === "No autorizado") {
      return { ok: false, error: "No autorizado" }
    }
    throw error
  }
  const parsed = normalizeInitiativeName(name)
  if (!parsed.ok) return parsed
  try {
    const updated = await updateInitiativeConfig(normalized, { name: parsed.name })
    if (!updated) return { ok: false, error: "La iniciativa no existe." }
    revalidatePath("/seguimiento")
    revalidatePath("/analytics")
    revalidatePath("/pm/seguimiento")
    return { ok: true, data: { name: updated.name } }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "No se pudo renombrar la iniciativa",
    }
  }
}

export type ArchiveSupabaseInitiativeResult = { ok: true } | { ok: false; error: string }
/**
 * Archiva UNA iniciativa de plataforma (085, solo supervisor): flag
 * `archived_at` reversible — el sync la saltea pero el historial
 * (`initiative_deliveries` + agregados 077/084 + buckets 082) se conserva
 * intacto. Espejo de `archiveTaskAction` (planillas).
 */
export async function archiveSupabaseInitiativeAction(schemaId: string): Promise<ArchiveSupabaseInitiativeResult> {
  const normalized = schemaId.trim()
  if (!isValidSchemaId(normalized)) {
    return { ok: false, error: "El ID de iniciativa no es un uuid válido" }
  }
  try {
    await requireSupervisor()
  } catch (error) {
    if (error instanceof Error && error.message === "No autorizado") {
      return { ok: false, error: "No autorizado" }
    }
    throw error
  }
  try {
    const existing = await getInitiative(normalized)
    if (!existing) return { ok: false, error: "La iniciativa no existe." }
    if (existing.archived_at) return { ok: true }
    await updateInitiativeConfig(normalized, { archivedAt: new Date().toISOString() })
    revalidatePath("/seguimiento")
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "No se pudo archivar la iniciativa",
    }
  }
}

/** Desarchiva UNA iniciativa de plataforma (085, solo supervisor): vuelve al sync normal. */
export async function unarchiveSupabaseInitiativeAction(schemaId: string): Promise<ArchiveSupabaseInitiativeResult> {
  const normalized = schemaId.trim()
  if (!isValidSchemaId(normalized)) {
    return { ok: false, error: "El ID de iniciativa no es un uuid válido" }
  }
  try {
    await requireSupervisor()
  } catch (error) {
    if (error instanceof Error && error.message === "No autorizado") {
      return { ok: false, error: "No autorizado" }
    }
    throw error
  }
  try {
    const existing = await getInitiative(normalized)
    if (!existing) return { ok: false, error: "La iniciativa no existe." }
    if (!existing.archived_at) return { ok: true }
    await updateInitiativeConfig(normalized, { archivedAt: null })
    revalidatePath("/seguimiento")
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "No se pudo desarchivar la iniciativa",
    }
  }
}

export type RpcLinkResult = { ok: true } | { ok: false; error: string }

/**
 * Vincula a mano un rpc_username a una persona (card "Sin vincular"): el
 * vínculo prevalece sobre el matching automático (se consulta primero) y
 * NUNCA pisa people.google_email — solo escribe rpc_person_links. Solo
 * supervisor (mismo patrón que register/delete).
 */
export async function linkRpcUserAction(rpcUsername: string, personId: string): Promise<RpcLinkResult> {
  let supervisorId: string
  try {
    supervisorId = await requireSupervisor()
  } catch (error) {
    if (error instanceof Error && error.message === "No autorizado") {
      return { ok: false, error: "No autorizado" }
    }
    throw error
  }
  const key = normalizeRpcUsername(rpcUsername ?? "")
  const target = (personId ?? "").trim()
  if (!key) return { ok: false, error: "El usuario RPC no es válido" }
  if (!target) return { ok: false, error: "Elegí a quién vincular" }
  const person = await getPersonById(target)
  if (!person) return { ok: false, error: "La persona no existe" }
  try {
    await upsertRpcPersonLink(key, person.id, supervisorId)
    revalidatePath("/seguimiento")
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "No se pudo vincular el usuario",
    }
  }
}

/**
 * Desvincula un rpc_username (vuelve al bucket "Sin vincular" salvo que el
 * automático lo matchee). Solo supervisor, mismo patrón que link.
 */
export async function unlinkRpcUserAction(rpcUsername: string): Promise<RpcLinkResult> {
  try {
    await requireSupervisor()
  } catch (error) {
    if (error instanceof Error && error.message === "No autorizado") {
      return { ok: false, error: "No autorizado" }
    }
    throw error
  }
  const key = normalizeRpcUsername(rpcUsername ?? "")
  if (!key) return { ok: false, error: "El usuario RPC no es válido" }
  try {
    await deleteRpcPersonLink(key)
    revalidatePath("/seguimiento")
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "No se pudo desvincular el usuario",
    }
  }
}

export type MemberDeliveriesResult =
  | {
      ok: true
      data: InitiativeDeliveryRow[]
      /**
       * Trabajo de la MISMA persona/fecha en OTRAS iniciativas (drill-down
       * 2026-09-16): las filas por tarea se rotulan con esto (cambio de
       * iniciativa, no bache). Misma fuente que el timeline.
       */
      externalWork: ExternalWorkInterval[]
    }
  | { ok: false; error: string }

export async function getMemberDayDeliveriesAction(
  artDate: string,
  schemaId: string,
  memberId: string,
): Promise<MemberDeliveriesResult> {
  if (!isISODate(artDate)) {
    return { ok: false, error: "La fecha no es válida (YYYY-MM-DD)" }
  }
  const normalizedSchema = schemaId.trim()
  if (!isValidSchemaId(normalizedSchema)) {
    return { ok: false, error: "El ID de iniciativa no es un uuid válido" }
  }
  const supervisorUserId = await requireAuth()
  try {
    // Las dos lecturas en paralelo (entregas + cobertura externa): una sola
    // query extra la cobertura, con la MISMA fuente que el timeline.
    const [data, externalWork] = await Promise.all([
      getMemberDayDeliveries(supervisorUserId, artDate, normalizedSchema, memberId),
      getMemberDayExternalWork(supervisorUserId, artDate, normalizedSchema, memberId),
    ])
    return { ok: true, data, externalWork }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "No se pudo cargar el detalle" }
  }
}

export type MemberTimelineResult = { ok: true; data: DayTimeline } | { ok: false; error: string }

/**
 * Timeline visual del día de un miembro (barra trabajo-vs-bache del
 * drill-down): misma validación que getMemberDayDeliveriesAction (fecha,
 * schema, roster global auditable) — solo cambia lo que devuelve.
 */
export async function getMemberDayTimelineAction(
  artDate: string,
  schemaId: string,
  memberId: string,
): Promise<MemberTimelineResult> {
  if (!isISODate(artDate)) {
    return { ok: false, error: "La fecha no es válida (YYYY-MM-DD)" }
  }
  const normalizedSchema = schemaId.trim()
  if (!isValidSchemaId(normalizedSchema)) {
    return { ok: false, error: "El ID de iniciativa no es un uuid válido" }
  }
  const supervisorUserId = await requireAuth()
  try {
    const data = await getMemberDayTimeline(supervisorUserId, artDate, normalizedSchema, memberId)
    return { ok: true, data }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "No se pudo cargar el detalle" }
  }
}

/**
 * Drill-down del día en UNA sola llamada (perf 2026-11-03): el modal abría tres
 * server actions en paralelo —entregas + cobertura, timeline y ventanas/exceso—
 * y cada una repetía roster, entregas del día, matches y cobertura externa.
 * Ahora viaja un único payload y el cliente hace UNA ida y vuelta (antes tres)
 * con una sola hidratación.
 *
 * Las tres piezas siguen saliendo de las MISMAS funciones que antes (cero
 * matemática nueva ni duplicada acá): `getMemberDayDeliveries` +
 * `getMemberDayExternalWork` para las filas y la cobertura, `getMemberDayTimeline`
 * para la timeline canónica y `getBacheWindowsCore` para ventanas, switches,
 * exceso y reuniones. `bache` degrada a vacío si el core falla (sin persona
 * vinculada no hay justificaciones), igual que el diálogo toleraba antes.
 */
export type MemberDayBacheDetail = {
  windows: JustifiedBacheWindow[]
  switches: BacheSwitchWindow[]
  excess: BacheExcessWindow[]
  auditGaps: BacheAuditGapPiece[]
  auditToleranceSeconds: number
  meetings: BacheMeetingWindow[]
}

export type MemberDayDetailResult =
  | {
      ok: true
      data: {
        deliveries: InitiativeDeliveryRow[]
        externalWork: ExternalWorkInterval[]
        timeline: DayTimeline
        bache: MemberDayBacheDetail
      }
    }
  | { ok: false; error: string }

const EMPTY_BACHE: MemberDayBacheDetail = {
  windows: [],
  switches: [],
  excess: [],
  auditGaps: [],
  auditToleranceSeconds: 0,
  meetings: [],
}

export async function getMemberDayDetailAction(
  artDate: string,
  schemaId: string,
  memberId: string,
  personId?: string | null,
): Promise<MemberDayDetailResult> {
  if (!isISODate(artDate)) {
    return { ok: false, error: "La fecha no es válida (YYYY-MM-DD)" }
  }
  const normalizedSchema = schemaId.trim()
  if (!isValidSchemaId(normalizedSchema)) {
    return { ok: false, error: "El ID de iniciativa no es un uuid válido" }
  }
  const supervisorUserId = await requireAuth()
  let viewer: BacheViewer = null
  try {
    const user = await getUserById(supervisorUserId)
    if (user) viewer = { userId: supervisorUserId, role: user.role }
  } catch {
    viewer = null
  }
  try {
    // Fase 1 (paralelo): filas del día + cobertura externa, una sola vez.
    const [deliveries, externalWork] = await Promise.all([
      getMemberDayDeliveries(supervisorUserId, artDate, normalizedSchema, memberId),
      getMemberDayExternalWork(supervisorUserId, artDate, normalizedSchema, memberId),
    ])
    const cleanPersonId = (personId ?? "").trim() || null
    // Fase 2 (paralelo): la timeline REUSA lo ya cargado (sin repetir entregas
    // ni cobertura externa) y las ventanas/exceso salen del core.
    const [timeline, bache] = await Promise.all([
      getMemberDayTimeline(supervisorUserId, artDate, normalizedSchema, memberId, {
        deliveries,
        externalWork,
        // `undefined` (no `null`) = que el service resuelva la persona del
        // roster: un caller sin `personId` no debe perder reuniones/cobertura.
        personId: cleanPersonId ?? undefined,
      }),
      getBacheWindowsCore(`supabase:${normalizedSchema}`, "", artDate, artDate, viewer, cleanPersonId),
    ])
    return {
      ok: true,
      data: {
        deliveries,
        externalWork,
        timeline,
        bache: bache.ok
          ? {
              windows: bache.data.windows,
              switches: bache.data.switches,
              excess: bache.data.excess,
              auditGaps: bache.data.auditGaps,
              auditToleranceSeconds: bache.data.auditToleranceSeconds,
              meetings: bache.data.meetings ?? [],
            }
          : EMPTY_BACHE,
      },
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "No se pudo cargar el detalle" }
  }
}
