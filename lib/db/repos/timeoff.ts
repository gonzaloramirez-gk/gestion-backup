/**
 * Time-off repository — per-tenant absences.
 */
import { randomUUID } from "node:crypto"

import { mutate, query, queryOne } from "../query"
import type { TimeOffRow } from "../schema"
import type { TimeOff, TimeOffStatus, TimeOffType } from "@/lib/domain"

export type NewTimeOff = { memberId: string; startDate: string; endDate: string; type: TimeOffType; note?: string; status?: TimeOffStatus }
export type UpdateTimeOff = { status: TimeOffStatus }

function toTimeOff(row: TimeOffRow): TimeOff {
  return {
    id: row.id,
    memberId: row.member_id,
    startDate: row.start_date,
    endDate: row.end_date,
    type: row.type as TimeOffType,
    status: row.status as TimeOffStatus,
    note: row.note ?? undefined,
    createdAt: row.created_at,
  }
}

export async function listTimeOffByMember(userId: string, memberId: string): Promise<TimeOff[]> {
  const rows = await query<TimeOffRow>("SELECT * FROM time_off WHERE user_id = ? AND member_id = ? ORDER BY start_date DESC", [userId, memberId])
  return rows.map(toTimeOff)
}

/**
 * Ausencias MANUALES que cubren `date` (inclusive), de cualquier tenant: es la
 * fuente del badge de licencias de /captchas (2026-11-23). Excluye sanciones
 * (no son licencias) y pedidos rechazados; pending/approved cuentan porque la
 * ausencia YA está cargada. Una sola query, sin pasar por el calendario PM.
 */
export async function listTimeOffCovering(date: string): Promise<TimeOff[]> {
  const rows = await query<TimeOffRow>(
    `SELECT * FROM time_off
     WHERE start_date <= ? AND end_date >= ? AND status <> 'rejected' AND type <> 'sanction'
     ORDER BY start_date`,
    [date, date],
  )
  return rows.map(toTimeOff)
}

export async function insertTimeOff(userId: string, input: NewTimeOff): Promise<TimeOff> {
  const id = randomUUID()
  const createdAt = new Date().toISOString()
  // Sanctions are imposed, not requested — always approved at write.
  // Other types default to pending unless an explicit status is passed.
  const status: TimeOffStatus = input.type === "sanction" ? "approved" : (input.status ?? "pending")
  await mutate(
    "INSERT INTO time_off (id, user_id, member_id, start_date, end_date, type, status, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [id, userId, input.memberId, input.startDate, input.endDate, input.type, status, input.note ?? null, createdAt],
  )
  const row = await queryOne<TimeOffRow>("SELECT * FROM time_off WHERE user_id = ? AND id = ?", [userId, id])
  if (!row) throw new Error(`Time-off ${id} could not be read after insert.`)
  return toTimeOff(row)
}

export async function updateTimeOffStatus(userId: string, id: string, status: TimeOffStatus): Promise<TimeOff | undefined> {
  await mutate("UPDATE time_off SET status = ? WHERE user_id = ? AND id = ?", [status, userId, id])
  const row = await queryOne<TimeOffRow>("SELECT * FROM time_off WHERE user_id = ? AND id = ?", [userId, id])
  return row ? toTimeOff(row) : undefined
}

export async function deleteTimeOff(userId: string, id: string): Promise<boolean> {
  const changes = await mutate("DELETE FROM time_off WHERE user_id = ? AND id = ?", [userId, id])
  return changes > 0
}

/**
 * Sanctions covering `date` (inclusive) for the given GLOBAL person ids.
 * Single batched read joining `members.person_id`: a sanction stored on ANY
 * member row of the same person blocks that person identity in every celula
 * (multi-celula fan-out). Overlapping sanction rows union naturally — any
 * covering row counts.
 */
export async function listSanctionsCovering(personIds: string[], date: string): Promise<TimeOff[]> {
  if (personIds.length === 0) return []
  const placeholders = personIds.map(() => "?").join(",")
  const rows = await query<TimeOffRow>(
    `SELECT t.* FROM time_off t
     JOIN members m ON m.id = t.member_id
     WHERE m.person_id IN (${placeholders})
       AND t.type = 'sanction'
       AND t.start_date <= ? AND t.end_date >= ?
     ORDER BY t.start_date ASC`,
    [...personIds, date, date],
  )
  return rows.map(toTimeOff)
}

/**
 * Every sanction starting on or before `date` (cross-tenant, no user scope).
 * The caller filters the extended guardias window
 * (`isSanctionedForGuardias`) in JS — one range query per weekend render.
 */
export async function listSanctionsUpTo(date: string): Promise<TimeOff[]> {
  const rows = await query<TimeOffRow>(
    "SELECT * FROM time_off WHERE type = 'sanction' AND start_date <= ? ORDER BY start_date ASC",
    [date],
  )
  return rows.map(toTimeOff)
}
