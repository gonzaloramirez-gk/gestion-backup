"use server"

/**
 * Actions de /seguimiento (superficie mínima):
 * - refreshSeguimientoAction: sincroniza contra la RPC (todas las
 *   registradas si `schema` es null/"todas", o solo la seleccionada) y
 *   revalida la ruta. Sin registradas → mensaje claro.
 * - registerInitiativeAction: registra una iniciativa por schema_id (uuid) y
 *   trae sus entregas en un paso (solo supervisor).
 * - deleteInitiativeAction: borra catálogo + deliveries (limpieza de test,
 *   solo supervisor).
 * - getMemberDayDeliveriesAction: drill-down on-demand de las tareas del día
 *   de un miembro (scope: roster global auditable, sino "No autorizado").
 */
import { revalidatePath } from "next/cache"

import { requireAuth } from "@/lib/auth-guard"
import { deleteInitiative } from "@/lib/db/repos/initiatives"
import { getUserById } from "@/lib/db/repos/users"
import { isISODate } from "@/lib/domain/date"
import { getMemberDayDeliveries, getMemberDayTimeline } from "@/lib/services/seguimiento"
import {
  isValidSchemaId,
  syncAllInitiatives,
  syncInitiativeDeliveries,
} from "@/lib/services/supabase-sync"
import type { InitiativeDeliveryRow } from "@/lib/db/schema"
import type { DayTimeline } from "@/lib/domain/seguimiento"

export type RefreshSeguimientoResult =
  | {
      ok: true
      synced: number
      upserted: number
      errors: Array<{ schemaId: string; name: string | null; error: string }>
    }
  | { ok: false; error: string }

/**
 * Actualizar: sincroniza primero y revalida después. Con schema
 * null/"todas" sincroniza todas las registradas (secuencial; el error de una
 * no frena a las demás y se reporta en `errors` sin romper el refresh); con
 * un schema puntual, solo esa. Sin iniciativas registradas → mensaje claro.
 * Solo supervisor (igual que register/delete): sin rol → `{ok:false}`.
 */
export async function refreshSeguimientoAction(
  schemaId: string | null = null,
): Promise<RefreshSeguimientoResult> {
  try {
    await requireSupervisor()
  } catch (error) {
    if (error instanceof Error && error.message === "No autorizado") {
      return { ok: false, error: "No autorizado" }
    }
    throw error
  }
  const normalized = schemaId && schemaId !== "todas" ? schemaId.trim() : null

  if (normalized) {
    if (!isValidSchemaId(normalized)) {
      return { ok: false, error: "El ID de iniciativa no es un uuid válido" }
    }
    try {
      const result = await syncInitiativeDeliveries(normalized)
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

  const outcomes = await syncAllInitiatives()
  revalidatePath("/seguimiento")
  if (outcomes.length === 0) {
    return { ok: false, error: "Registrá primero una iniciativa con su ID" }
  }
  const errors: Array<{ schemaId: string; name: string | null; error: string }> = []
  for (const outcome of outcomes) {
    if (!outcome.ok) errors.push({ schemaId: outcome.schemaId, name: outcome.name, error: outcome.error })
  }
  return {
    ok: true,
    synced: outcomes.reduce((acc, o) => acc + (o.ok ? o.fetched : 0), 0),
    upserted: outcomes.reduce((acc, o) => acc + (o.ok ? o.upserted : 0), 0),
    errors,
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
    const result = await syncInitiativeDeliveries(normalized)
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

export type MemberDeliveriesResult =
  | { ok: true; data: InitiativeDeliveryRow[] }
  | { ok: false; error: string }

export async function getMemberDayDeliveriesAction(
  artDate: string,
  schemaId: string | null,
  memberId: string,
): Promise<MemberDeliveriesResult> {
  if (!isISODate(artDate)) {
    return { ok: false, error: "La fecha no es válida (YYYY-MM-DD)" }
  }
  const normalizedSchema = schemaId && schemaId !== "todas" ? schemaId.trim() : null
  if (normalizedSchema && !isValidSchemaId(normalizedSchema)) {
    return { ok: false, error: "El ID de iniciativa no es un uuid válido" }
  }
  const supervisorUserId = await requireAuth()
  try {
    const data = await getMemberDayDeliveries(supervisorUserId, artDate, normalizedSchema, memberId)
    return { ok: true, data }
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
  schemaId: string | null,
  memberId: string,
): Promise<MemberTimelineResult> {
  if (!isISODate(artDate)) {
    return { ok: false, error: "La fecha no es válida (YYYY-MM-DD)" }
  }
  const normalizedSchema = schemaId && schemaId !== "todas" ? schemaId.trim() : null
  if (normalizedSchema && !isValidSchemaId(normalizedSchema)) {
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
