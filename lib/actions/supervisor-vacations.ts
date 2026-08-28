"use server"

/**
 * Server actions de vacaciones de SUPERVISORES (self-service) — pedir las
 * propias desde /vacations y gestionarlas desde /pm/vacations. Patrón de
 * lib/actions/holidays.ts: auth → fn dentro de runActionResult →
 * revalidatePath en ok. El role check vive en el service (supervisor para
 * pedir, PM para aprobar/cancelar/config); acá solo se exige sesión.
 */
import { revalidatePath } from "next/cache"

import { runActionResult, type ActionResult } from "@/lib/actions/result"
import { getCurrentUserId } from "@/lib/auth"
import type { SupervisorVacationConfig, SupervisorVacationRequest } from "@/lib/services/supervisor-vacations"
import {
  approveSupervisorVacation,
  cancelSupervisorVacation,
  requestSupervisorVacation,
  updateSupervisorVacationConfig,
} from "@/lib/services/supervisor-vacations"
import type { VacationBlockInput } from "@/lib/domain/vacations"

/** Revalida los dos destinos que muestran datos de vacaciones de supervisores. */
function revalidateSupervisorVacationPaths(): void {
  revalidatePath("/vacations")
  revalidatePath("/pm/vacations")
}

/** Pedido propio del supervisor (self-service) — el rules engine valida server-side. */
export async function requestSupervisorVacationAction(
  blocks: VacationBlockInput[],
): Promise<ActionResult<SupervisorVacationRequest>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(() => requestSupervisorVacation(userId, blocks))
  if (result.ok) revalidateSupervisorVacationPaths()
  return result
}

/** Aprobación SOLO PM (no hay self-approval ni aprobación de otro supervisor). */
export async function approveSupervisorVacationAction(requestId: string): Promise<ActionResult<SupervisorVacationRequest>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(() => approveSupervisorVacation(userId, requestId))
  if (result.ok) revalidateSupervisorVacationPaths()
  return result
}

/** Cancelación SOLO PM — libera las semanas de la célula de supervisores. */
export async function cancelSupervisorVacationAction(requestId: string): Promise<ActionResult<null>> {
  const userId = await getCurrentUserId()
  if (!userId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(() => cancelSupervisorVacation(userId, requestId).then(() => null))
  if (result.ok) revalidateSupervisorVacationPaths()
  return result
}

/** Config de máx de bloques del supervisor (2 default, 3 a elección de la PM). */
export async function updateSupervisorVacationConfigAction(
  userId: string,
  maxBlocks: number,
): Promise<ActionResult<SupervisorVacationConfig>> {
  const actorId = await getCurrentUserId()
  if (!actorId) return { ok: false, error: "No autenticado." }
  const result = await runActionResult(() => updateSupervisorVacationConfig(actorId, userId, maxBlocks))
  if (result.ok) revalidateSupervisorVacationPaths()
  return result
}