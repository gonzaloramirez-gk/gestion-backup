/**
 * Vacation use cases (VR-1..VR-10) — orquesta domain puro + repos.
 *
 * - Persona: SOLO CREA (decisión con la PM — ya no edita ni cancela). El
 *   rules engine valida SIEMPRE server-side y el guard de 30 días PER-BLOQUE
 *   (VR-9, todayISO ART) sigue vigente en su camino (editVacation/
 *   cancelVacation, usados por tests/regresión).
 * - Supervisor de célula: approve/cancel — el primero que aprueba cuenta, el
 *   resto no-op (VR-7); autorización por users.celula === request.celula
 *   (D9), con fallback al owner del member cuando la célula es NULL (caso
 *   legacy). ADEMÁS edita/cancela pedidos (el supervisor gestiona la célula):
 *   la cancelación SIN guard de 30 días; la edición SÍ (guard sobre las
 *   fechas nuevas).
 * - PM: approve/cancel con role check (requirePm en la action). El RECHAZO
 *   fue ELIMINADO como resultado (decisión con la PM): el único resultado no
 *   aprobado es CANCELADO — libera las semanas y no cuenta contra el máximo
 *   del usuario (migración 045 convirtió los rechazados existentes).
 * - La race condition de célula la resuelve el repo (INSERT condicional sobre
 *   TODOS los bloques en transaction "write"); acá solo está el pre-check de
 *   UX (D6).
 */
import { cache } from "react"

import type { VacationRequest } from "@/lib/db/repos/vacations-switch"
import {
  cancelVacationRequest as cancelRepo,
  getVacationRequest,
  insertVacationRequest,
  listVacationsByCelula as listByCelulaRepo,
  listVacationsByMember as listByMemberRepo,
  setVacationApproval,
  updateVacationRequestBlocks,
  VacationConflictError,
  VacationOwnConflictError,
} from "@/lib/db/repos/vacations-switch"
import { getVacationUserConfig, upsertVacationUserConfig, type VacationUserConfig } from "@/lib/db/repos/vacation-config-switch"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch"
import { getUserById, listSupervisorsByCelula } from "@/lib/db/repos/users-switch"
import { getHolidaysSet } from "@/lib/services/holidays"
import {
  blocksNoticeIssue,
  blockConflictEnd,
  VACATION_REQUEST_DEADLINE_MESSAGE,
  vacationRequestsOpen,
  validateVacationRequest,
  type VacationBlockInput,
} from "@/lib/domain/vacations"
import { todayISO } from "@/lib/domain/date"
import { notifyVacationApproved, notifyVacationRejected, notifyVacationRequested } from "@/lib/services/notifications"

const memoByCelula = cache((celula: string) => listByCelulaRepo(celula))
const memoByMember = cache((memberId: string) => listByMemberRepo(memberId))
const memoConfig = cache((memberId: string) => getVacationUserConfig(memberId))

export { VacationConflictError, VacationOwnConflictError }
export type { VacationRequest }
export type { VacationUserConfig }
export type { VacationBlockInput }

/** Config del usuario con defaults (fila ausente → default de la migración). */
export async function getVacationConfig(memberId: string): Promise<VacationUserConfig> {
  return memoConfig(memberId)
}

/** Member de la persona (id + célula del owner), o undefined si no le pertenece. */
async function memberOfPerson(personId: string, memberId: string) {
  const members = await listMembersGlobalWithPerson()
  const member = members.find((m) => m.id === memberId && m.personId === personId)
  return member ?? undefined
}

/**
 * Rango de solicitudes ACTIVAS de la célula (pre-check por BLOQUE, no
 * envolvente). Excluye los pedidos del PROPIO member (excludeMemberId) para
 * que el pre-check nunca marque a la persona contra sí misma (fix doble
 * submit: el pedido propio recién creado aparecía como "de la célula").
 */
async function activeCellRanges(celula: string, excludeMemberId?: string) {
  const requests = await listByCelulaRepo(celula)
  return requests
    .filter((request) => !request.cancelledAt && request.memberId !== excludeMemberId)
    .flatMap((request) =>
      request.blocks.map((block) => ({ start: block.startDate, end: block.exclEnd ?? block.endDate })),
    )
}

/**
 * Bloques de 7 días que el member ya tiene pedidos y ACTIVOS (no cancelados)
 * — el límite ACUMULADO de maxBlocks (regla confirmada). Suma `blocks.length`
 * de todos los pedidos no cancelados; excludeRequestId resta el pedido que se
 * está editando para que una edición no se bloquee a sí misma.
 */
async function activeBlockCount(memberId: string, excludeRequestId?: string): Promise<number> {
  const requests = await listVacationsByMember(memberId)
  return requests
    .filter((request) => !request.cancelledAt && request.id !== excludeRequestId)
    .reduce((total, request) => total + request.blocks.length, 0)
}

/** Rango de feriados a cachear: cubre todos los anclas del pedido. */
function holidayRange(blocks: VacationBlockInput[]): string {
  const anchors = blocks.map((block) => block.startDate).sort()
  return anchors[0] ?? todayISO()
}

/**
 * Puerta de producción (flag manual, decisión del usuario): el pedido de
 * vacaciones de los MIEMBROS queda deshabilitado en producción hasta que
 * VACACIONES_HABILITADAS="true" (Vercel: editar la env var + redeploy abre
 * el flujo sin tocar código). Fail-closed: en producción SIN la variable el
 * pedido queda deshabilitado. Fuera de producción (dev/tests) siempre
 * habilitado. Los supervisores y el PM NO pasan por esta puerta — solo el
 * autoservicio de los miembros (requestVacation + planner de /mis-tareas).
 */
export function memberVacationsEnabled(): boolean {
  if (process.env.NODE_ENV !== "production") return true
  return process.env.VACACIONES_HABILITADAS?.trim().toLowerCase() === "true"
}

/**
 * Solicitud nueva multi-bloque. Cada `startDate` es el LUNES ANCLA que eligió
 * la persona; el rules engine aplica la corrección por feriado (VR-2) y el
 * repo persiste los planes corregidos (consecutivos o salteados).
 *
 * `opts.today` (ISO ART) es inyectable para tests: la puerta del plazo corre
 * con esa fecha; el default es hoy en ART (todayISO), la misma fuente que el
 * resto del dominio.
 */
export async function requestVacation(
  personId: string,
  input: { memberId: string; blocks: VacationBlockInput[] },
  opts?: { today?: string },
): Promise<VacationRequest> {
  // Plazo de pedido (31/10/2026 inclusive, ART) — la puerta MÁS dura: corre
  // ANTES que el gate de producción y que cualquier acceso a la DB (defensa
  // server-side aunque la UI esté desactualizada).
  if (!vacationRequestsOpen(opts?.today)) {
    throw new Error(VACATION_REQUEST_DEADLINE_MESSAGE)
  }
  if (!memberVacationsEnabled()) {
    throw new Error("El pedido de vacaciones está deshabilitado por ahora. Avisale a tu supervisor.")
  }
  const member = await memberOfPerson(personId, input.memberId)
  if (!member) throw new Error("No estás vinculado a este miembro.")

  const celula = member.celula ?? member.userId
  const config = await getVacationConfig(input.memberId)
  const today = todayISO()
  const usedBlocks = await activeBlockCount(input.memberId)
  const [holidays, cellRanges] = await Promise.all([
    getHolidaysSet(holidayRange(input.blocks), "2027-12-31"),
    activeCellRanges(celula, input.memberId),
  ])

  const validation = validateVacationRequest({
    blocks: input.blocks,
    config,
    cellRanges,
    holidays,
    today,
    usedBlocks,
  })
  if (!validation.ok) {
    const first = validation.issues.find((issue) => issue.severity === "error")
    throw new Error(first?.message ?? "La solicitud no cumple las reglas de vacaciones.")
  }

  const request = await insertVacationRequest({
    userId: member.userId,
    memberId: input.memberId,
    celula,
    blocks: validation.plans.map((plan) => ({
      startDate: plan.startDate,
      endDate: plan.endDate,
      exclEnd: blockConflictEnd(plan),
    })),
  }).catch((error) => {
    // Race de célula (VR-5): el pre-check pasó pero OTRO compañero insertó
    // en el mismo instante → siempre gana el primero.
    if (error instanceof VacationConflictError) {
      throw new Error(
        "Otro compañero de tu célula pidió esas fechas justo antes que vos — siempre gana el primero. Elegí otras semanas.",
      )
    }
    throw error
  })
  await notifyVacationRequested({
    requestId: request.id,
    celula,
    ownerUserId: member.userId,
    memberName: request.memberName ?? member.name,
    startDate: request.startDate,
    endDate: request.endDate,
  })
  return request
}

/**
 * Edición (D10): reemplaza los bloques y resetea AMBAS aprobaciones a pending
 * (re-aprobación). Guard de 30 días PER-BLOQUE sobre los bloques ACTUALES
 * (VR-9): todos deben estar ≥ 30 días out para editar el pedido completo.
 */
export async function editVacation(
  personId: string,
  requestId: string,
  input: { memberId: string; blocks: VacationBlockInput[] },
): Promise<VacationRequest> {
  const request = await getVacationRequest(requestId)
  if (!request) throw new Error("Solicitud no encontrada.")
  const member = await memberOfPerson(personId, request.memberId)
  if (!member) throw new Error("Solo podés editar tus propios pedidos.")
  if (request.cancelledAt) throw new Error("El pedido fue cancelado.")

  const today = todayISO()
  const notice = blocksNoticeIssue(today, request.blocks)
  if (notice) throw new Error(notice.message)

  const config = await getVacationConfig(request.memberId)
  const usedBlocks = await activeBlockCount(request.memberId, requestId)
  const [holidays, cellRanges] = await Promise.all([
    getHolidaysSet(holidayRange(input.blocks), "2027-12-31"),
    activeCellRanges(request.celula, request.memberId),
  ])
  const validation = validateVacationRequest({
    blocks: input.blocks,
    config,
    cellRanges,
    holidays,
    today,
    usedBlocks,
  })
  if (!validation.ok) {
    const first = validation.issues.find((issue) => issue.severity === "error")
    throw new Error(first?.message ?? "La solicitud no cumple las reglas de vacaciones.")
  }

  const updated = await updateVacationRequestBlocks(requestId, {
    blocks: validation.plans.map((plan) => ({
      startDate: plan.startDate,
      endDate: plan.endDate,
      exclEnd: blockConflictEnd(plan),
    })),
    celula: request.celula,
  }).catch((error) => {
    // Race de célula en la edición: otro compañero insertó en el mismo instante.
    if (error instanceof VacationConflictError) {
      throw new Error(
        "Otro compañero de tu célula pidió esas fechas justo antes que vos — siempre gana el primero. Elegí otras semanas.",
      )
    }
    throw error
  })
  await notifyVacationRequested({
    requestId: updated.id,
    celula: updated.celula,
    ownerUserId: member.userId,
    memberName: updated.memberName ?? member.name,
    startDate: updated.startDate,
    endDate: updated.endDate,
    edited: true,
  })
  return updated
}

/**
 * Cancelación (VR-9, per-bloque): TODOS los bloques deben estar ≥ 30 días
 * out; setea cancelled_at y el pedido sale del bloqueo de célula.
 */
export async function cancelVacation(personId: string, requestId: string): Promise<void> {
  const request = await getVacationRequest(requestId)
  if (!request) throw new Error("Solicitud no encontrada.")
  const member = await memberOfPerson(personId, request.memberId)
  if (!member) throw new Error("Solo podés cancelar tus propios pedidos.")
  if (request.cancelledAt) return // idempotente

  const today = todayISO()
  const notice = blocksNoticeIssue(today, request.blocks)
  if (notice) throw new Error(notice.message)

  const cancelled = await cancelRepo(requestId)
  if (!cancelled) throw new Error("Solicitud no encontrada.")
}

/**
 * Cancelación por el SUPERVISOR de la célula (D9) — el supervisor gestiona la
 * célula: SIN guard de 30 días, puede cancelar en cualquier momento.
 * Idempotente: un pedido ya cancelado no vuelve a tocarse.
 */
export async function cancelVacationSupervisor(userId: string, requestId: string): Promise<void> {
  const request = await getVacationRequest(requestId)
  if (!request) throw new Error("Solicitud no encontrada.")
  await assertSupervisorCanAct(userId, request)
  if (request.cancelledAt) return // idempotente

  const cancelled = await cancelRepo(requestId)
  if (!cancelled) throw new Error("Solicitud no encontrada.")
}

/**
 * Cancelación por la PM (cross-tenant): la PM también puede cancelar un
 * pedido de cualquier célula — libera las semanas de la célula y no cuenta
 * contra el máximo del usuario. Idempotente: un pedido ya cancelado no
 * vuelve a tocarse. SIN guard de 30 días como el supervisor (la gestión la
 * hace cualquiera de los dos roles).
 */
export async function cancelVacationPm(userId: string, requestId: string): Promise<void> {
  const user = await getUserById(userId)
  if (!user || user.role !== "pm") throw new Error("No autorizado.")

  const request = await getVacationRequest(requestId)
  if (!request) throw new Error("Solicitud no encontrada.")
  if (request.cancelledAt) return // idempotente

  const cancelled = await cancelRepo(requestId)
  if (!cancelled) throw new Error("Solicitud no encontrada.")
}

/**
 * Edición por el SUPERVISOR de la célula (D9): reemplaza los bloques y
 * resetea AMBAS aprobaciones a pending (re-aprobación). Guard de 30 días
 * sobre las fechas NUEVAS (ninguna puede empezar a menos de 30 días de hoy —
 * regla del usuario confirmada); el resto de las reglas del rules engine se
 * validan igual que en editVacation.
 */
export async function editVacationSupervisor(
  userId: string,
  requestId: string,
  blocks: VacationBlockInput[],
): Promise<VacationRequest> {
  const request = await getVacationRequest(requestId)
  if (!request) throw new Error("Solicitud no encontrada.")
  await assertSupervisorCanAct(userId, request)
  if (request.cancelledAt) throw new Error("El pedido fue cancelado.")

  const config = await getVacationConfig(request.memberId)
  const usedBlocks = await activeBlockCount(request.memberId, requestId)
  const [holidays, cellRanges] = await Promise.all([
    getHolidaysSet(holidayRange(blocks), "2027-12-31"),
    activeCellRanges(request.celula, request.memberId),
  ])
  const today = todayISO()
  const validation = validateVacationRequest({
    blocks,
    config,
    cellRanges,
    holidays,
    today,
    usedBlocks,
  })
  // Guard de 30 días sobre las fechas NUEVAS: el supervisor puede editar,
  // pero NINGUNA fecha nueva puede empezar a menos de 30 días de hoy (regla
  // del usuario confirmada). Corre sobre el inicio REAL planificado (ya
  // corrido por feriado/continuación) y ANTES del chequeo .ok — el guard es
  // la regla dura, mismo criterio que el camino de la persona (editVacation).
  const notice = blocksNoticeIssue(
    today,
    validation.plans.map((plan) => ({ startDate: plan.startDate, endDate: plan.endDate })),
  )
  if (notice) throw new Error(notice.message)
  if (!validation.ok) {
    const first = validation.issues.find((issue) => issue.severity === "error")
    throw new Error(first?.message ?? "La solicitud no cumple las reglas de vacaciones.")
  }

  const updated = await updateVacationRequestBlocks(requestId, {
    blocks: validation.plans.map((plan) => ({
      startDate: plan.startDate,
      endDate: plan.endDate,
      exclEnd: blockConflictEnd(plan),
    })),
    celula: request.celula,
  }).catch((error) => {
    // Race de célula en la edición: otro compañero insertó en el mismo instante.
    if (error instanceof VacationConflictError) {
      throw new Error(
        "Otro compañero de tu célula pidió esas fechas justo antes que vos — siempre gana el primero. Elegí otras semanas.",
      )
    }
    throw error
  })
  await notifyVacationRequested({
    requestId: updated.id,
    celula: updated.celula,
    ownerUserId: request.userId,
    memberName: updated.memberName ?? "Miembro",
    startDate: updated.startDate,
    endDate: updated.endDate,
    edited: true,
  })
  return updated
}

/** Autorización de supervisor de célula (D9). */
async function assertSupervisorCanAct(userId: string, request: VacationRequest): Promise<void> {
  const user = await getUserById(userId)
  if (!user || user.role !== "supervisor") throw new Error("No autorizado.")
  const isOwnerFallback = request.celula === user.id
  const isSameCell = user.celula !== null && user.celula === request.celula
  if (!isSameCell && !isOwnerFallback) throw new Error("No autorizado.")
}

/** Primer supervisor que aprueba cuenta; el resto es no-op (VR-7). */
export async function approveVacationSupervisor(userId: string, requestId: string): Promise<VacationRequest> {
  const request = await getVacationRequest(requestId)
  if (!request) throw new Error("Solicitud no encontrada.")
  if (request.cancelledAt) throw new Error("El pedido fue cancelado.")
  await assertSupervisorCanAct(userId, request)

  if (request.statusSupervisor === "approved") return request // no-op: ya decidió otro
  if (request.statusSupervisor === "rejected") throw new Error("El pedido ya fue rechazado por el supervisor.")

  const updated = await setVacationApproval(requestId, "status_supervisor", "approved", null)
  if (!updated) throw new Error("Solicitud no encontrada.")
  if (updated.status === "approved") {
    await notifyVacationApproved({
      requestId: updated.id,
      celula: updated.celula,
      ownerUserId: request.userId,
      memberName: updated.memberName ?? "Miembro",
      startDate: updated.startDate,
      endDate: updated.endDate,
    })
  }
  return updated
}

// Ya no hay UI que lo use — el rechazo fue reemplazado por cancelación
// (migración 045); se mantiene por compatibilidad/tests.
export async function rejectVacationSupervisor(
  userId: string,
  requestId: string,
  reason?: string,
): Promise<VacationRequest> {
  const request = await getVacationRequest(requestId)
  if (!request) throw new Error("Solicitud no encontrada.")
  if (request.cancelledAt) throw new Error("El pedido fue cancelado.")
  await assertSupervisorCanAct(userId, request)

  if (request.statusSupervisor !== "pending") throw new Error("El pedido ya no está pendiente de aprobación.")

  const updated = await setVacationApproval(requestId, "status_supervisor", "rejected", reason ?? null)
  if (!updated) throw new Error("Solicitud no encontrada.")
  await notifyVacationRejected({
    requestId: updated.id,
    celula: updated.celula,
    ownerUserId: request.userId,
    memberName: updated.memberName ?? "Miembro",
    startDate: updated.startDate,
    endDate: updated.endDate,
    reason: reason ?? undefined,
  })
  return updated
}

export async function approveVacationPm(userId: string, requestId: string): Promise<VacationRequest> {
  const user = await getUserById(userId)
  if (!user || user.role !== "pm") throw new Error("No autorizado.")

  const request = await getVacationRequest(requestId)
  if (!request) throw new Error("Solicitud no encontrada.")
  if (request.cancelledAt) throw new Error("El pedido fue cancelado.")
  if (request.statusPm === "approved") return request // no-op
  if (request.statusPm === "rejected") throw new Error("El pedido ya fue rechazado por la PM.")

  const updated = await setVacationApproval(requestId, "status_pm", "approved", null)
  if (!updated) throw new Error("Solicitud no encontrada.")
  if (updated.status === "approved") {
    await notifyVacationApproved({
      requestId: updated.id,
      celula: updated.celula,
      ownerUserId: request.userId,
      memberName: updated.memberName ?? "Miembro",
      startDate: updated.startDate,
      endDate: updated.endDate,
    })
  }
  return updated
}

// Ya no hay UI que lo use — el rechazo fue reemplazado por cancelación
// (migración 045); se mantiene por compatibilidad/tests.
export async function rejectVacationPm(userId: string, requestId: string, reason?: string): Promise<VacationRequest> {
  const user = await getUserById(userId)
  if (!user || user.role !== "pm") throw new Error("No autorizado.")

  const request = await getVacationRequest(requestId)
  if (!request) throw new Error("Solicitud no encontrada.")
  if (request.cancelledAt) throw new Error("El pedido fue cancelado.")
  if (request.statusPm !== "pending") throw new Error("El pedido ya no está pendiente de aprobación.")

  const updated = await setVacationApproval(requestId, "status_pm", "rejected", reason ?? null)
  if (!updated) throw new Error("Solicitud no encontrada.")
  await notifyVacationRejected({
    requestId: updated.id,
    celula: updated.celula,
    ownerUserId: request.userId,
    memberName: updated.memberName ?? "Miembro",
    startDate: updated.startDate,
    endDate: updated.endDate,
    reason: reason ?? undefined,
  })
  return updated
}

/** Solicitudes de una célula (vistas supervisor/PM y calendario de célula). */
export async function listVacationsByCelula(celula: string): Promise<VacationRequest[]> {
  return memoByCelula(celula)
}

/** Solicitudes propias de un member (vista persona). */
export async function listVacationsByMember(memberId: string): Promise<VacationRequest[]> {
  return memoByMember(memberId)
}

/** Members de una persona (para la vista /mis-tareas/vacaciones). */
export async function listMembersForPerson(personId: string) {
  const members = await listMembersGlobalWithPerson()
  return members.filter((member) => member.personId === personId)
}

/** Célula de un member (users.celula del owner, fallback: owner id). */
export async function celulaOfMember(memberId: string): Promise<string> {
  const members = await listMembersGlobalWithPerson()
  const member = members.find((m) => m.id === memberId)
  if (!member) throw new Error("Miembro no encontrado.")
  return member.celula ?? member.userId
}

/** Supervisores de una célula (para la UI de aprobación supervisor). */
export async function supervisorsOfCelula(celula: string): Promise<Array<{ id: string; username: string }>> {
  const supervisors = await listSupervisorsByCelula(celula)
  return supervisors.map((user) => ({ id: user.id, username: user.username }))
}

/** Actualiza config (antigüedad/máx bloques) — supervisor del member o PM. */
export async function updateVacationConfig(
  actorId: string,
  memberId: string,
  input: { seniorityYears: number; maxBlocks: number },
): Promise<VacationUserConfig> {
  const actor = await getUserById(actorId)
  if (!actor) throw new Error("No autenticado.")
  const members = await listMembersGlobalWithPerson()
  const member = members.find((m) => m.id === memberId)
  if (!member) throw new Error("Miembro no encontrado.")

  const isPm = actor.role === "pm"
  const isOwner = member.userId === actorId
  if (!isPm && !isOwner) throw new Error("No autorizado.")

  const seniorityYears = Math.max(0, Math.trunc(Number(input.seniorityYears) || 0))
  const maxBlocks = Math.min(3, Math.max(2, Math.trunc(Number(input.maxBlocks) || 2)))
  return upsertVacationUserConfig(memberId, { seniorityYears, maxBlocks, updatedBy: actorId })
}