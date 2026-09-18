"use server"

/**
 * Justificaciones de baches (spec V1): crear/anular con permiso autoritativo
 * en el server (supervisor dueño de la célula; PM read-only). La lógica
 * testeable vive en `gap-justifications-core.ts`; acá solo el wrapper
 * "use server" que resuelve la sesión.
 */
import { getCurrentUserId } from "@/lib/auth"
import {
  createGapJustificationCore,
  listActiveGapJustificationsCore,
  voidGapJustificationCore,
  type CreateGapJustificationInput,
} from "./gap-justifications-core"
import type { JustifiedGapRef } from "@/lib/domain/gap-justification-keys"
import type { ActionResult } from "./result"
import type { GapJustification } from "@/lib/db/repos/gap-justifications-switch"

export async function createGapJustificationAction(
  input: CreateGapJustificationInput,
): Promise<ActionResult<GapJustification>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  return createGapJustificationCore(userId, input)
}

export async function voidGapJustificationAction(justificationId: string): Promise<ActionResult<GapJustification>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  return voidGapJustificationCore(userId, justificationId)
}

/**
 * Justificaciones ACTIVAS de UN (task, member) o UN (task, person) en el
 * rango — solo (fecha, desde, hasta) para el pintado azul de la timeline de
 * `task-sheet-detail` (sheets) y vistas Supabase. Mismo guard que la vista
 * (sesión válida). Supabase (`supabase:<schema>`) exige `personId` y lee por
 * persona; sheets exige `memberId`.
 */
export async function listActiveGapJustificationsAction(
  taskId: string,
  memberId: string,
  desde: string,
  hasta: string,
  personId?: string | null,
): Promise<ActionResult<JustifiedGapRef[]>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  return listActiveGapJustificationsCore(userId, taskId, memberId, desde, hasta, personId ?? null)
}
