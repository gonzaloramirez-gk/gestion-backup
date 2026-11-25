/**
 * Productivity hours repository (libsql — behavioral source of truth).
 *
 * Two tables (migration 124):
 * - `productivity_hours_members`: the PM-managed allowlist. The corporate email
 *   is the operator-facing key; `person_id` is resolved when it exists. Revoking
 *   sets `revoked_at` (never deletes) and the partial unique index keeps one
 *   ACTIVE row per email.
 * - `productivity_hours`: declared busy intervals. One activation = one immutable
 *   row. At most one OPEN interval per person (partial unique index), so a double
 *   click or two tabs cannot declare overlapping state.
 *
 * Time rules (S8): `started_at` comes from the server, never the client. The
 * interval belongs to the ART day it started and never crosses midnight: the
 * stale/day-end sweep closes it at 23:59:59 ART of `started_date`.
 */
import { randomUUID } from "node:crypto"

import { mutate, query, queryOne } from "../query"
import { toArgDate } from "@/lib/domain/date"
import { endOfProductivityDayIso } from "@/lib/domain/productivity-hours"
import type { ProductivityHourRow, ProductivityHoursMemberRow } from "../schema"

export type ProductivityClosedReason = "user" | "auto_day_end" | "revoked" | "auto_stale"
export type ProductivitySource = "self" | "supervisor" | "pm"

export type ProductivityMember = {
  id: string
  email: string
  personId: string | null
  addedByUserId: string
  addedAt: string
  revokedByUserId: string | null
  revokedAt: string | null
  active: boolean
}

export type ProductivityInterval = {
  id: string
  personId: string
  /** Jornada ART del inicio (YYYY-MM-DD). */
  startedDate: string
  startedAt: string
  endedAt: string | null
  closedReason: ProductivityClosedReason | null
  source: ProductivitySource
  createdByUserId: string
  createdAt: string
  updatedAt: string
  voidedAt: string | null
}

export type AddProductivityMemberInput = {
  email: string
  actorUserId: string
  /** people.id when the caller already resolved it; otherwise looked up by email. */
  personId?: string | null
  now?: Date
}

export type RevokeProductivityMemberInput = {
  actorUserId: string
  id?: string
  email?: string
  now?: Date
}

export type OpenProductivityIntervalInput = {
  personId: string
  actorUserId: string
  now?: Date
}

export type CloseProductivityIntervalInput = {
  personId: string
  actorUserId: string
  reason: ProductivityClosedReason
  now?: Date
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function normalizeEmail(email: string): string {
  const value = email.trim().toLowerCase()
  if (!EMAIL.test(value)) throw new Error("Email corporativo inválido.")
  return value
}

function isoNow(now?: Date): string {
  return (now ?? new Date()).toISOString()
}

/** ART date (YYYY-MM-DD) of an ISO timestamp. */
function artDateOf(iso: string): string {
  return toArgDate(iso)
}

function toMember(row: ProductivityHoursMemberRow): ProductivityMember {
  return {
    id: row.id,
    email: row.email,
    personId: row.person_id ?? null,
    addedByUserId: row.added_by_user_id,
    addedAt: row.added_at,
    revokedByUserId: row.revoked_by_user_id ?? null,
    revokedAt: row.revoked_at ?? null,
    active: row.revoked_at === null,
  }
}

function toReason(value: string | null): ProductivityClosedReason | null {
  return value === "user" || value === "auto_day_end" || value === "revoked" || value === "auto_stale"
    ? value
    : null
}

function toSource(value: string): ProductivitySource {
  return value === "supervisor" || value === "pm" ? value : "self"
}

function toInterval(row: ProductivityHourRow): ProductivityInterval {
  return {
    id: row.id,
    personId: row.person_id,
    startedDate: row.started_date,
    startedAt: row.started_at,
    endedAt: row.ended_at ?? null,
    closedReason: toReason(row.closed_reason ?? null),
    source: toSource(row.source),
    createdByUserId: row.created_by_user_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    voidedAt: row.voided_at ?? null,
  }
}

// ---------------------------------------------------------------------------
// Allowlist
// ---------------------------------------------------------------------------

export async function listProductivityMembers(includeRevoked = false): Promise<ProductivityMember[]> {
  const rows = await query<ProductivityHoursMemberRow>(
    includeRevoked
      ? "SELECT * FROM productivity_hours_members ORDER BY lower(email)"
      : "SELECT * FROM productivity_hours_members WHERE revoked_at IS NULL ORDER BY lower(email)",
  )
  return rows.map(toMember)
}

/** Active membership for a person, matching by id first and corporate email second. */
export async function isProductivityMember(input: {
  personId?: string | null
  email?: string | null
}): Promise<boolean> {
  const personId = (input.personId ?? "").trim()
  const email = (input.email ?? "").trim().toLowerCase()
  if (!personId && !email) return false
  const row = await queryOne<{ id: string }>(
    `SELECT id FROM productivity_hours_members
      WHERE revoked_at IS NULL
        AND (person_id = ? OR (? <> '' AND lower(email) = ?))
      LIMIT 1`,
    [personId, email, email],
  )
  return Boolean(row)
}

export async function addProductivityMember(input: AddProductivityMemberInput): Promise<ProductivityMember> {
  const email = normalizeEmail(input.email)
  if (!input.actorUserId.trim()) throw new Error("Falta el usuario que da el alta.")
  const now = isoNow(input.now)

  const existing = await queryOne<ProductivityHoursMemberRow>(
    "SELECT * FROM productivity_hours_members WHERE revoked_at IS NULL AND lower(email) = ? LIMIT 1",
    [email],
  )
  if (existing) return toMember(existing)

  let personId = (input.personId ?? "").trim() || null
  if (!personId) {
    const person = await queryOne<{ id: string }>(
      "SELECT id FROM people WHERE lower(google_email) = ? LIMIT 1",
      [email],
    )
    personId = person?.id ?? null
  }

  await mutate(
    `INSERT INTO productivity_hours_members
       (id, email, person_id, added_by_user_id, added_at, revoked_by_user_id, revoked_at)
     VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
    [randomUUID(), email, personId, input.actorUserId, now],
  )
  const created = await queryOne<ProductivityHoursMemberRow>(
    "SELECT * FROM productivity_hours_members WHERE revoked_at IS NULL AND lower(email) = ? LIMIT 1",
    [email],
  )
  if (!created) throw new Error("No se pudo crear el habilitado.")
  return toMember(created)
}

/**
 * Revokes an active membership and closes that person's open interval.
 * Order matters: close first, revoke second. If the second write fails, the
 * person keeps the permission (safe) instead of losing history.
 */
export async function revokeProductivityMember(
  input: RevokeProductivityMemberInput,
): Promise<{ member: ProductivityMember; closedInterval: ProductivityInterval | null }> {
  const now = isoNow(input.now)
  const id = (input.id ?? "").trim()
  const email = (input.email ?? "").trim().toLowerCase()
  if (!id && !email) throw new Error("Falta el habilitado a dar de baja.")

  const row = id
    ? await queryOne<ProductivityHoursMemberRow>(
        "SELECT * FROM productivity_hours_members WHERE id = ? AND revoked_at IS NULL LIMIT 1",
        [id],
      )
    : await queryOne<ProductivityHoursMemberRow>(
        "SELECT * FROM productivity_hours_members WHERE revoked_at IS NULL AND lower(email) = ? LIMIT 1",
        [email],
      )
  if (!row) throw new Error("Esa persona no está habilitada.")

  let closedInterval: ProductivityInterval | null = null
  // S12: a member added BEFORE the person existed has `person_id` NULL. Revoking
  // must still close the open interval (otherwise the mode keeps suppressing
  // baches after the permission is gone), so resolve the person by email here.
  let personId = row.person_id
  if (!personId) {
    const person = await queryOne<{ id: string }>(
      "SELECT id FROM people WHERE lower(google_email) = ? LIMIT 1",
      [row.email.toLowerCase()],
    )
    personId = person?.id ?? null
  }
  if (personId) {
    closedInterval = await closeProductivityInterval({
      personId,
      actorUserId: input.actorUserId,
      reason: "revoked",
      now: input.now,
    })
  }
  await mutate(
    `UPDATE productivity_hours_members
        SET revoked_at = ?, revoked_by_user_id = ?, person_id = COALESCE(person_id, ?)
      WHERE id = ?`,
    [now, input.actorUserId, personId, row.id],
  )
  const revoked = { ...toMember(row), revokedAt: now, revokedByUserId: input.actorUserId, active: false }
  return { member: revoked, closedInterval }
}

// ---------------------------------------------------------------------------
// Intervals
// ---------------------------------------------------------------------------

export async function findOpenProductivityInterval(personId: string): Promise<ProductivityInterval | null> {
  const row = await queryOne<ProductivityHourRow>(
    `SELECT * FROM productivity_hours
      WHERE person_id = ? AND ended_at IS NULL AND voided_at IS NULL
      LIMIT 1`,
    [personId],
  )
  return row ? toInterval(row) : null
}

export async function listOpenProductivityIntervals(): Promise<ProductivityInterval[]> {
  const rows = await query<ProductivityHourRow>(
    "SELECT * FROM productivity_hours WHERE ended_at IS NULL AND voided_at IS NULL ORDER BY started_at",
  )
  return rows.map(toInterval)
}

/** Intervals whose ART start date falls in the inclusive range. */
export async function listProductivityIntervalsByDateRange(
  fromDate: string,
  toDate: string,
  personIds?: readonly string[],
): Promise<ProductivityInterval[]> {
  if (!fromDate || !toDate) throw new Error("Rango de fechas inválido.")
  const ids = (personIds ?? []).filter((id) => id.trim().length > 0)
  const args: string[] = [fromDate, toDate]
  let sql =
    "SELECT * FROM productivity_hours WHERE started_date >= ? AND started_date <= ? AND voided_at IS NULL"
  if (ids.length > 0) {
    sql += ` AND person_id IN (${ids.map(() => "?").join(", ")})`
    args.push(...ids)
  }
  sql += " ORDER BY started_date, started_at"
  const rows = await query<ProductivityHourRow>(sql, args)
  return rows.map(toInterval)
}

/**
 * Opens the person's interval. Idempotent: if one is already open it is
 * returned with `created: false` instead of throwing on the unique index.
 */
export async function openProductivityInterval(
  input: OpenProductivityIntervalInput,
): Promise<{ interval: ProductivityInterval; created: boolean }> {
  const personId = input.personId.trim()
  if (!personId) throw new Error("Falta la persona.")
  if (!input.actorUserId.trim()) throw new Error("Falta el usuario que activa el modo.")

  const now = isoNow(input.now)
  const today = artDateOf(now)
  const existing = await findOpenProductivityInterval(personId)
  if (existing) {
    // Un intervalo abierto del MISMO día es idempotencia (doble click).
    if (existing.startedDate === today) return { interval: existing, created: false }
    // De un día anterior: quedó huérfano (olvido). Se cierra donde debía
    // cerrarse, no ahora, y se abre el de hoy. Sin esto el índice único
    // bloquearía toda activación futura y la duración se mediría contra hoy.
    const endIso = endOfProductivityDayIso(existing.startedDate)
    await mutate(
      `UPDATE productivity_hours
          SET ended_at = ?, closed_reason = 'auto_stale', updated_at = ?
        WHERE id = ?`,
      [endIso, endIso, existing.id],
    )
  }

  await mutate(
    `INSERT INTO productivity_hours
       (id, person_id, started_date, started_at, ended_at, closed_reason, source,
        created_by_user_id, created_at, updated_at, voided_at)
     VALUES (?, ?, ?, ?, NULL, NULL, 'self', ?, ?, ?, NULL)`,
    [randomUUID(), personId, today, now, input.actorUserId, now, now],
  )
  const created = await findOpenProductivityInterval(personId)
  if (!created) throw new Error("No se pudo abrir el modo de horas de productividad.")
  return { interval: created, created: true }
}

/** Closes the person's open interval. Returns null when there was none. */
export async function closeProductivityInterval(
  input: CloseProductivityIntervalInput,
): Promise<ProductivityInterval | null> {
  const personId = input.personId.trim()
  if (!personId) throw new Error("Falta la persona.")
  const open = await findOpenProductivityInterval(personId)
  if (!open) return null
  const nowDate = input.now ?? new Date()
  const now = nowDate.toISOString()
  // Corte duro 18:00 ART: un cierre pedido después de la ventana termina en el
  // corte, no en la hora del click (si no, el tramo inventaría minutos de noche).
  const cutoffMs = Date.parse(endOfProductivityDayIso(open.startedDate))
  const startMs = Date.parse(open.startedAt)
  // +1 ms: the DB CHECK requires a strictly positive interval. A legacy row
  // that started at/after the cutoff closes with ~0 s instead of crashing.
  const effectiveMs = Math.max(startMs + 1, Math.min(nowDate.getTime(), cutoffMs))
  const endedAt = new Date(effectiveMs).toISOString()
  const reason = nowDate.getTime() > cutoffMs ? "auto_day_end" : input.reason
  await mutate(
    `UPDATE productivity_hours
        SET ended_at = ?, closed_reason = ?, updated_at = ?
      WHERE id = ?`,
    [endedAt, reason, now, open.id],
  )
  return { ...open, endedAt, closedReason: reason, updatedAt: now }
}

/**
 * Safety net: closes every interval left open on a previous ART day at 23:59:59
 * of its own start date. `auto_stale` is visible to supervisors on purpose — a
 * forgotten switch is information, not noise to hide.
 */
export async function closeStaleProductivityIntervals(
  todayDate: string,
): Promise<ProductivityInterval[]> {
  const rows = await query<ProductivityHourRow>(
    `SELECT * FROM productivity_hours
      WHERE ended_at IS NULL AND voided_at IS NULL AND started_date < ?
      ORDER BY started_at`,
    [todayDate],
  )
  const closed: ProductivityInterval[] = []
  for (const row of rows) {
    const cutoffMs = Date.parse(endOfProductivityDayIso(row.started_date))
    const startMs = Date.parse(row.started_at)
    // Legacy rows may start at/after the cutoff; keep the CHECK satisfied.
    const endMs = Math.max(startMs + 1, Number.isFinite(cutoffMs) ? cutoffMs : startMs + 1)
    const endIso = new Date(endMs).toISOString()
    await mutate(
      `UPDATE productivity_hours
          SET ended_at = ?, closed_reason = 'auto_stale', updated_at = ?
        WHERE id = ?`,
      [endIso, endIso, row.id],
    )
    closed.push({
      ...toInterval(row),
      endedAt: endIso,
      closedReason: "auto_stale",
      updatedAt: endIso,
    })
  }
  return closed
}


