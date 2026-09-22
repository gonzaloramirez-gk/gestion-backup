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
 * - linkRpcUserAction/unlinkRpcUserAction: vínculo manual rpc_username →
 *   persona desde la card "Sin vincular" (solo supervisor; no pisa
 *   people.google_email, solo rpc_person_links) + revalida la ruta.
 * - getMemberDayDeliveriesAction: drill-down on-demand de las tareas del día
 *   de un miembro (scope: iniciativa concreta + roster global auditable,
 *   sino "No autorizado").
 *
 * Los syncs manuales (refresh/register) usan `forceFull: true`: preservan el
 * comportamiento pre-ventana (conteos sobre todo el historial). La
 * optimización por ventana vive en el worker (ventana + full diario).
 */
import { revalidatePath } from "next/cache"

import { requireAuth } from "@/lib/auth-guard"
import { deleteInitiative } from "@/lib/db/repos/initiatives"
import { getPersonById } from "@/lib/db/repos/people"
import { deleteRpcPersonLink, normalizeRpcUsername, upsertRpcPersonLink } from "@/lib/db/repos/rpc-links"
import { getUserById } from "@/lib/db/repos/users"
import { isISODate } from "@/lib/domain/date"
import { getMemberDayDeliveries, getMemberDayExternalWork, getMemberDayTimeline } from "@/lib/services/seguimiento"
import {
  isValidSchemaId,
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
    const result = await syncInitiativeDeliveries(normalized, { forceFull: true })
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
    const result = await syncInitiativeDeliveries(normalized, { forceFull: true })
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
 * de test: en uso real las iniciativas no se borran.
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
