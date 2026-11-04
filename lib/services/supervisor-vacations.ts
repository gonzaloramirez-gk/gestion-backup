/**
 * Supervisor vacation use cases (decisión con el usuario) — orquesta domain
 * puro + repos.
 *
 * - El supervisor PIDE SUS PROPIAS vacaciones desde /vacations con el MISMO
 *   rules engine que los miembros (validateVacationRequest) — solo cambia el
 *   contexto: la ocupación de célula corre entre SUPERVISORES (los pedidos de
 *   miembros NO bloquean al supervisor ni son bloqueados por él: la célula de
 *   supervisores es un dominio aparte) y la aprobación es SOLO de la PM (no
 *   hay otra aprobación ni self-approval).
 * - PM: approve/cancel con role check. Sin rechazo (política vigente): el
 *   único resultado no aprobado es CANCELADO — libera las semanas y no cuenta
 *   contra el máximo del supervisor. La PM también cancela pedidos YA
 *   aprobados (decisión con el usuario).
 * - max_blocks por supervisor: 2 default, 3 a elección de la PM
 *   (updateSupervisorVacationConfig).
 *
 * Sin memoización (React cache) a propósito: los tests del módulo mutan la
 * config entre pedidos y un cache de proceso devolvería datos viejos; las
 * páginas son force-dynamic.
 */
import { getUserById } from "@/lib/db/repos/users-switch"
import { getHolidaysSet } from "@/lib/services/holidays"
import { blockConflictEnd, validateVacationRequest, type VacationBlockInput } from "@/lib/domain/vacations"
import { todayISO } from "@/lib/domain/date"
import {
  getSupervisorVacationConfig as getConfigRepo,
  getSupervisorVacationRequest,
  insertSupervisorVacationRequest,
  listAllSupervisorVacations as listAllRepo,
  listSupervisorVacationsByCelula as listByCelulaRepo,
  listSupervisorVacationsByUser as listByUserRepo,
  setSupervisorVacationStatus,
  upsertSupervisorVacationConfig,
  VacationConflictError,
  type SupervisorVacationConfig,
  type SupervisorVacationRequest,
} from "@/lib/db/repos/supervisor-vacations-switch"

export type { SupervisorVacationRequest }
export type { SupervisorVacationConfig }
export type { VacationBlockInput }

/** Config del supervisor con defaults (fila ausente → 2 bloques). */
export async function getSupervisorVacationConfig(userId: string): Promise<{ maxBlocks: number }> {
  const config = await getConfigRepo(userId)
  return { maxBlocks: config.maxBlocks }
}

/**
 * Rango de solicitudes ACTIVAS de OTROS supervisores (de CUALQUIER célula —
 * supercélula global: los supervisores se validan entre sí sin importar su
 * célula). Excluye los pedidos del PROPIO supervisor (excludeUserId) para
 * que el pre-check nunca marque a la persona contra sí misma — misma
 * semántica que activeCellRanges del dominio de miembros, pero SOLO entre
 * supervisores: los pedidos de miembros no entran (decisión con el usuario).
 */
async function activeSupervisorRanges(excludeUserId?: string) {
  const requests = await listAllRepo()
  return requests
    .filter((request) => request.status !== "cancelled" && request.userId !== excludeUserId)
    .flatMap((request) =>
      request.blocks.map((block) => ({ start: block.startDate, end: block.exclEnd ?? block.endDate })),
    )
}

/** Bloques ACTIVOS (no cancelados) del propio supervisor — límite ACUMULADO. */
async function activeSupervisorBlockCount(userId: string): Promise<number> {
  const requests = await listByUserRepo(userId)
  return requests
    .filter((request) => request.status !== "cancelled")
    .reduce((total, request) => total + request.blocks.length, 0)
}

/** Rango de feriados a cachear: cubre todos los anclas del pedido. */
function holidayRange(blocks: VacationBlockInput[]): string {
  const anchors = blocks.map((block) => block.startDate).sort()
  return anchors[0] ?? todayISO()
}

/**
 * Solicitud nueva multi-bloque del PROPIO supervisor (self-service). Mismo
 * rules engine que el flujo de miembros: corrección por feriado, continuación
 * consecutiva, meses habilitados, máx de bloques ACUMULADO y colisión — pero
 * la colisión corre SOLO contra OTROS supervisores (de CUALQUIER célula: la
 * supercélula de supervisores es global; los miembros no bloquean al
 * supervisor ni son bloqueados por él).
 *
 * La PM entra por acá también (decisión con el usuario): sus vacaciones se
 * cargan desde /pm/vacations y quedan 'approved' al instante, porque no hay
 * nadie que la valide. Comparte el MISMO pool de bloqueo: los supervisores la
 * ven en su calendario y no pueden pedir esas semanas.
 */
export async function requestSupervisorVacation(
  userId: string,
  blocks: VacationBlockInput[],
): Promise<SupervisorVacationRequest> {
  const user = await getUserById(userId)
  if (!user || (user.role !== "supervisor" && user.role !== "pm")) throw new Error("No autorizado.")
  const autoApproved = user.role === "pm"

  const celula = user.celula ?? user.id
  const config = await getSupervisorVacationConfig(userId)
  const today = todayISO()
  const usedBlocks = await activeSupervisorBlockCount(userId)
  const [holidays, cellRanges] = await Promise.all([
    getHolidaysSet(holidayRange(blocks), "2027-12-31"),
    activeSupervisorRanges(userId),
  ])

  const validation = validateVacationRequest({
    blocks,
    config: { seniorityYears: 0, maxBlocks: config.maxBlocks },
    cellRanges,
    holidays,
    today,
    usedBlocks,
  })
  if (!validation.ok) {
    const first = validation.issues.find((issue) => issue.severity === "error")
    throw new Error(first?.message ?? "La solicitud no cumple las reglas de vacaciones.")
  }

  const request = await insertSupervisorVacationRequest({
    userId,
    celula,
    status: autoApproved ? "approved" : "pending",
    blocks: validation.plans.map((plan) => ({
      startDate: plan.startDate,
      endDate: plan.endDate,
      exclEnd: blockConflictEnd(plan),
    })),
  }).catch((error) => {
    // Race de supercélula (VR-5 global): el pre-check pasó pero OTRO
    // supervisor insertó en el mismo instante → siempre gana el primero.
    if (error instanceof VacationConflictError) {
      throw new Error(
        "Otro supervisor pidió esas fechas justo antes que vos — siempre gana el primero. Elegí otras semanas.",
      )
    }
    throw error
  })
  return request
}

/**
 * Aprobación SOLO PM (decisión con el usuario: no hay self-approval ni
 * aprobación de otro supervisor). Idempotente: un pedido ya aprobado se
 * devuelve como está (no-op).
 */
export async function approveSupervisorVacation(userId: string, requestId: string): Promise<SupervisorVacationRequest> {
  const user = await getUserById(userId)
  if (!user || user.role !== "pm") throw new Error("No autorizado.")

  const request = await getSupervisorVacationRequest(requestId)
  if (!request) throw new Error("Solicitud no encontrada.")
  if (request.status === "cancelled") throw new Error("El pedido fue cancelado.")
  if (request.status === "approved") return request // idempotente: ya decidió la PM

  const updated = await setSupervisorVacationStatus(requestId, "approved")
  if (!updated) throw new Error("Solicitud no encontrada.")
  return updated
}

/**
 * Cancelación SOLO PM — libera las semanas de la célula de supervisores y no
 * cuenta contra el máximo. Idempotente: un pedido ya cancelado no vuelve a
 * tocarse. Puede cancelar pedidos pendientes Y ya aprobados (decisión con el
 * usuario).
 */
export async function cancelSupervisorVacation(userId: string, requestId: string): Promise<void> {
  const user = await getUserById(userId)
  if (!user || user.role !== "pm") throw new Error("No autorizado.")

  const request = await getSupervisorVacationRequest(requestId)
  if (!request) throw new Error("Solicitud no encontrada.")
  if (request.status === "cancelled") return // idempotente

  const updated = await setSupervisorVacationStatus(requestId, "cancelled")
  if (!updated) throw new Error("Solicitud no encontrada.")
}

/** Solicitudes de supervisores de una célula (vista PM, agrupada por célula). */
export async function listSupervisorVacationsByCelula(celula: string): Promise<SupervisorVacationRequest[]> {
  return listByCelulaRepo(celula)
}

/** TODAS las solicitudes de supervisores, de cualquier célula (supercélula global). */
export async function listAllSupervisorVacations(): Promise<SupervisorVacationRequest[]> {
  return listAllRepo()
}

/** Solicitudes propias de un supervisor (su vista /vacations). */
export async function listSupervisorVacationsByUser(userId: string): Promise<SupervisorVacationRequest[]> {
  return listByUserRepo(userId)
}

/** Config del supervisor (máx de bloques) — SOLO la PM (decisión con el usuario). */
export async function updateSupervisorVacationConfig(
  actorId: string,
  userId: string,
  maxBlocks: number,
): Promise<SupervisorVacationConfig> {
  const actor = await getUserById(actorId)
  if (!actor || actor.role !== "pm") throw new Error("No autorizado.")

  const clamped = Math.min(3, Math.max(2, Math.trunc(Number(maxBlocks) || 2)))
  return upsertSupervisorVacationConfig(userId, { maxBlocks: clamped, updatedBy: actorId })
}