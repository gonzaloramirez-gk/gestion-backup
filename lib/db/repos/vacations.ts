/**
 * Vacation requests repository (migration 039).
 *
 * Race condition de célula (VR-5): el INSERT es condicional —
 * `INSERT ... SELECT ... WHERE NOT EXISTS` dentro de una transacción
 * `transaction("write")` (patrón meetings.ts:58). SQLite serializa los
 * writers: si dos miembros de la misma célula insertan el mismo bloque al
 * mismo tiempo, gana el primer INSERT y el segundo ve rowsAffected === 0 →
 * VacationConflictError. El pre-check del service es solo UX; la DB es el
 * árbitro final.
 *
 * Los pedidos cancelados (cancelled_at IS NOT NULL) quedan FUERA del bloqueo
 * de célula (D10).
 */
import { randomUUID } from "node:crypto"

import { mutate, query, queryOne } from "../query"
import { getDb } from "../connection"
import type { VacationRequestRow, VacationStatus } from "../schema"
import { vacationStatus, type VacationDerivedStatus } from "@/lib/domain/vacations"

/** Conflicto de solapamiento de célula — gana el primer INSERT (VR-5). */
export class VacationConflictError extends Error {
  constructor() {
    super("Alguien de tu célula ya tiene vacaciones en ese período.")
    this.name = "VacationConflictError"
  }
}

export type VacationRequest = {
  id: string
  userId: string
  memberId: string
  celula: string
  startDate: string
  endDate: string
  blocks: number
  statusSupervisor: VacationStatus
  statusPm: VacationStatus
  rejectionReason: string | null
  cancelledAt: string | null
  createdAt: string
  updatedAt: string
  /** Nombre del miembro (LEFT JOIN members) — null si fue eliminado. */
  memberName: string | null
  /** Estado derivado (D3): cancelled → rejected → approved → pending. */
  status: VacationDerivedStatus
}

export type NewVacationRequest = {
  userId: string
  memberId: string
  celula: string
  startDate: string
  endDate: string
  blocks: number
}

type JoinedRow = VacationRequestRow & { member_name: string | null }

function toVacationRequest(row: JoinedRow): VacationRequest {
  return {
    id: row.id,
    userId: row.user_id,
    memberId: row.member_id,
    celula: row.celula,
    startDate: row.start_date,
    endDate: row.end_date,
    blocks: row.blocks,
    statusSupervisor: row.status_supervisor,
    statusPm: row.status_pm,
    rejectionReason: row.rejection_reason,
    cancelledAt: row.cancelled_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    memberName: row.member_name,
    status: vacationStatus({
      statusSupervisor: row.status_supervisor,
      statusPm: row.status_pm,
      cancelledAt: row.cancelled_at,
    }),
  }
}

const SELECT_JOINED = `
  SELECT v.*, m.name AS member_name
  FROM vacation_requests v
  LEFT JOIN members m ON m.id = v.member_id`

/**
 * Inserta una solicitud SOLO si no hay otra activa (no cancelada) de la misma
 * célula que solape el rango. Devuelve la fila insertada o lanza
 * VacationConflictError (rowsAffected === 0 → perdió la carrera).
 */
export async function insertVacationRequest(input: NewVacationRequest): Promise<VacationRequest> {
  const client = await getDb()
  const tx = await client.transaction("write")
  try {
    const id = randomUUID()
    const now = new Date().toISOString()
    const result = await tx.execute({
      sql: `INSERT INTO vacation_requests
              (id, user_id, member_id, celula, start_date, end_date, blocks,
               status_supervisor, status_pm, created_at, updated_at)
            SELECT ?, ?, ?, ?, ?, ?, ?, 'pending', 'pending', ?, ?
            WHERE NOT EXISTS (
              SELECT 1 FROM vacation_requests v
              WHERE v.celula = ? AND v.cancelled_at IS NULL
                AND v.start_date <= ? AND v.end_date >= ?
            )`,
      args: [
        id,
        input.userId,
        input.memberId,
        input.celula,
        input.startDate,
        input.endDate,
        input.blocks,
        now,
        now,
        input.celula,
        input.endDate,
        input.startDate,
      ],
    })
    if (Number(result.rowsAffected) === 0) {
      await tx.rollback()
      throw new VacationConflictError()
    }
    const row = await tx.execute({ sql: `${SELECT_JOINED} WHERE v.id = ?`, args: [id] })
    await tx.commit()
    return toVacationRequest(row.rows[0] as unknown as JoinedRow)
  } catch (error) {
    if (error instanceof VacationConflictError) throw error
    await tx.rollback()
    throw error
  }
}

/**
 * Edición post-aprobación (D10): actualiza fechas/bloques y resetea AMBAS
 * aprobaciones a pending (re-aprobación) SOLO si los nuevos días no solapan
 * otra solicitud activa de la célula. rowsAffected === 0 → conflicto.
 */
export async function updateVacationRequestDates(
  id: string,
  input: { startDate: string; endDate: string; blocks: number; celula: string },
): Promise<VacationRequest> {
  const client = await getDb()
  const tx = await client.transaction("write")
  try {
    const now = new Date().toISOString()
    const result = await tx.execute({
      sql: `UPDATE vacation_requests
            SET start_date = ?, end_date = ?, blocks = ?,
                status_supervisor = 'pending', status_pm = 'pending',
                rejection_reason = NULL, updated_at = ?
            WHERE id = ? AND cancelled_at IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM vacation_requests v
                WHERE v.id <> ? AND v.celula = ? AND v.cancelled_at IS NULL
                  AND v.start_date <= ? AND v.end_date >= ?
              )`,
      args: [
        input.startDate,
        input.endDate,
        input.blocks,
        now,
        id,
        id,
        input.celula,
        input.endDate,
        input.startDate,
      ],
    })
    if (Number(result.rowsAffected) === 0) {
      // Distinguir cancelado vs conflicto para el mensaje correcto.
      const existing = await tx.execute({ sql: `${SELECT_JOINED} WHERE v.id = ?`, args: [id] })
      await tx.rollback()
      const row = existing.rows[0] as unknown as JoinedRow | undefined
      if (!row) throw new Error("Solicitud no encontrada.")
      if (row.cancelled_at) throw new Error("El pedido fue cancelado.")
      throw new VacationConflictError()
    }
    const row = await tx.execute({ sql: `${SELECT_JOINED} WHERE v.id = ?`, args: [id] })
    await tx.commit()
    return toVacationRequest(row.rows[0] as unknown as JoinedRow)
  } catch (error) {
    if (error instanceof VacationConflictError || error instanceof Error && error.message === "Solicitud no encontrada." || error instanceof Error && error.message === "El pedido fue cancelado.") throw error
    await tx.rollback()
    throw error
  }
}

export async function cancelVacationRequest(id: string): Promise<VacationRequest | undefined> {
  const now = new Date().toISOString()
  const changes = await mutate(
    "UPDATE vacation_requests SET cancelled_at = ?, updated_at = ? WHERE id = ? AND cancelled_at IS NULL",
    [now, now, id],
  )
  if (changes === 0) return undefined
  const row = await queryOne<JoinedRow>(`${SELECT_JOINED} WHERE v.id = ?`, [id])
  return row ? toVacationRequest(row) : undefined
}

export async function getVacationRequest(id: string): Promise<VacationRequest | undefined> {
  const row = await queryOne<JoinedRow>(`${SELECT_JOINED} WHERE v.id = ?`, [id])
  return row ? toVacationRequest(row) : undefined
}

/** Solicitudes de una célula (activas y canceladas), por fecha de inicio. */
export async function listVacationsByCelula(celula: string): Promise<VacationRequest[]> {
  const rows = await query<JoinedRow>(
    `${SELECT_JOINED} WHERE v.celula = ? ORDER BY v.start_date ASC, v.created_at ASC`,
    [celula],
  )
  return rows.map(toVacationRequest)
}

/** Solicitudes de un member (las propias de la persona en esa célula). */
export async function listVacationsByMember(memberId: string): Promise<VacationRequest[]> {
  const rows = await query<JoinedRow>(
    `${SELECT_JOINED} WHERE v.member_id = ? ORDER BY v.start_date DESC, v.created_at DESC`,
    [memberId],
  )
  return rows.map(toVacationRequest)
}

/** Transición de una columna de aprobación (supervisor o PM). */
export async function setVacationApproval(
  id: string,
  column: "status_supervisor" | "status_pm",
  status: VacationStatus,
  rejectionReason: string | null,
): Promise<VacationRequest | undefined> {
  const now = new Date().toISOString()
  const changes = await mutate(
    `UPDATE vacation_requests SET ${column} = ?, rejection_reason = COALESCE(?, rejection_reason), updated_at = ?
     WHERE id = ? AND cancelled_at IS NULL`,
    [status, rejectionReason, now, id],
  )
  if (changes === 0) return undefined
  const row = await queryOne<JoinedRow>(`${SELECT_JOINED} WHERE v.id = ?`, [id])
  return row ? toVacationRequest(row) : undefined
}