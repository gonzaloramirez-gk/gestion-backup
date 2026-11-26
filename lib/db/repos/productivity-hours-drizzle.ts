/**
 * Productivity hours repository — Postgres/Drizzle mirror.
 *
 * Same public API and semantics as ./productivity-hours (the behavioral source
 * of truth). Rows are already camelCase here, so no remap is needed. Kept in
 * lockstep by hand: any change to the rules must land in both modules and in
 * ./productivity-hours-switch.
 */
import { randomUUID } from "node:crypto"

import { and, eq, isNull, lt, or, sql } from "drizzle-orm"

import { toArgDate } from "@/lib/domain/date"
import { endOfProductivityDayIso } from "@/lib/domain/productivity-hours"
import { getDrizzleDb } from "../drizzle"
import { profiles } from "../auth-custom-schema"
import { people, productivityHours, productivityHoursMembers } from "../drizzle-schema"
import type {
  AddProductivityMemberInput,
  CloseProductivityIntervalInput,
  OpenProductivityIntervalInput,
  ProductivityClosedReason,
  ProductivityInterval,
  ProductivityMember,
  ProductivitySource,
  RevokeProductivityMemberInput,
} from "./productivity-hours"

export type {
  AddProductivityMemberInput,
  CloseProductivityIntervalInput,
  OpenProductivityIntervalInput,
  ProductivityClosedReason,
  ProductivityInterval,
  ProductivityMember,
  ProductivitySource,
  RevokeProductivityMemberInput,
} from "./productivity-hours"

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function normalizeEmail(email: string): string {
  const value = email.trim().toLowerCase()
  if (!EMAIL.test(value)) throw new Error("Email corporativo inválido.")
  return value
}

function isoNow(now?: Date): string {
  return (now ?? new Date()).toISOString()
}

function toMember(row: typeof productivityHoursMembers.$inferSelect): ProductivityMember {
  return {
    id: row.id,
    email: row.email,
    personId: row.personId ?? null,
    addedByUserId: row.addedByUserId,
    addedAt: row.addedAt,
    revokedByUserId: row.revokedByUserId ?? null,
    revokedAt: row.revokedAt ?? null,
    active: row.revokedAt === null,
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

function toInterval(row: typeof productivityHours.$inferSelect): ProductivityInterval {
  return {
    id: row.id,
    personId: row.personId,
    startedDate: row.startedDate,
    startedAt: row.startedAt,
    endedAt: row.endedAt ?? null,
    closedReason: toReason(row.closedReason ?? null),
    source: toSource(row.source),
    createdByUserId: row.createdByUserId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    voidedAt: row.voidedAt ?? null,
  }
}

export async function listProductivityMembers(includeRevoked = false): Promise<ProductivityMember[]> {
  const db = getDrizzleDb()
  const rows = await db
    .select()
    .from(productivityHoursMembers)
    .where(includeRevoked ? undefined : isNull(productivityHoursMembers.revokedAt))
    .orderBy(sql`lower(${productivityHoursMembers.email})`)
  return rows.map(toMember)
}

export async function isProductivityMember(input: {
  personId?: string | null
  email?: string | null
}): Promise<boolean> {
  const personId = (input.personId ?? "").trim()
  const email = (input.email ?? "").trim().toLowerCase()
  if (!personId && !email) return false
  const db = getDrizzleDb()
  const active = isNull(productivityHoursMembers.revokedAt)
  const match =
    personId && email
      ? or(eq(productivityHoursMembers.personId, personId), sql`lower(${productivityHoursMembers.email}) = ${email}`)
      : personId
        ? eq(productivityHoursMembers.personId, personId)
        : sql`lower(${productivityHoursMembers.email}) = ${email}`
  const rows = await db
    .select({ id: productivityHoursMembers.id })
    .from(productivityHoursMembers)
    .where(and(active, match))
    .limit(1)
  return rows.length > 0
}

export async function addProductivityMember(input: AddProductivityMemberInput): Promise<ProductivityMember> {
  const email = normalizeEmail(input.email)
  if (!input.actorUserId.trim()) throw new Error("Falta el usuario que da el alta.")
  const now = isoNow(input.now)
  const db = getDrizzleDb()

  const existing = await db
    .select()
    .from(productivityHoursMembers)
    .where(and(isNull(productivityHoursMembers.revokedAt), sql`lower(${productivityHoursMembers.email}) = ${email}`))
    .limit(1)
  if (existing[0]) return toMember(existing[0])

  let personId = (input.personId ?? "").trim() || null
  if (!personId) {
    // Identidad unificada: el email canonico es profiles.email; google_email
    // queda como fallback para los historicos sin profile.
    const person = await db
      .select({ id: people.id })
      .from(people)
      .leftJoin(profiles, eq(people.profileId, profiles.id))
      .where(sql`lower(coalesce(${profiles.email}, ${people.googleEmail})) = ${email}`)
      .limit(1)
    personId = person[0]?.id ?? null
  }

  const inserted = await db
    .insert(productivityHoursMembers)
    .values({
      id: randomUUID(),
      email,
      personId,
      addedByUserId: input.actorUserId,
      addedAt: now,
    })
    .returning()
  const row = inserted[0]
  if (!row) throw new Error("No se pudo crear el habilitado.")
  return toMember(row)
}

/** Close first, revoke second: a failed second write leaves the permission intact. */
export async function revokeProductivityMember(
  input: RevokeProductivityMemberInput,
): Promise<{ member: ProductivityMember; closedInterval: ProductivityInterval | null }> {
  const now = isoNow(input.now)
  const id = (input.id ?? "").trim()
  const email = (input.email ?? "").trim().toLowerCase()
  if (!id && !email) throw new Error("Falta el habilitado a dar de baja.")
  const db = getDrizzleDb()

  const rows = await db
    .select()
    .from(productivityHoursMembers)
    .where(
      and(
        isNull(productivityHoursMembers.revokedAt),
        id
          ? eq(productivityHoursMembers.id, id)
          : sql`lower(${productivityHoursMembers.email}) = ${email}`,
      ),
    )
    .limit(1)
  const row = rows[0]
  if (!row) throw new Error("Esa persona no está habilitada.")

  let closedInterval: ProductivityInterval | null = null
  // S12: `person_id` can be NULL when the email was enabled before the person
  // existed. Revoking must still close the open interval, so resolve by email.
  let personId = row.personId
  if (!personId) {
    const matches = await db
      .select({ id: people.id })
      .from(people)
      .leftJoin(profiles, eq(people.profileId, profiles.id))
      .where(sql`lower(coalesce(${profiles.email}, ${people.googleEmail})) = ${row.email.toLowerCase()}`)
      .limit(1)
    personId = matches[0]?.id ?? null
  }
  if (personId) {
    closedInterval = await closeProductivityInterval({
      personId,
      actorUserId: input.actorUserId,
      reason: "revoked",
      now: input.now,
    })
  }
  await db
    .update(productivityHoursMembers)
    .set({
      revokedAt: now,
      revokedByUserId: input.actorUserId,
      ...(personId && !row.personId ? { personId } : null),
    })
    .where(eq(productivityHoursMembers.id, row.id))

  return {
    member: { ...toMember(row), revokedAt: now, revokedByUserId: input.actorUserId, active: false },
    closedInterval,
  }
}

export async function findOpenProductivityInterval(personId: string): Promise<ProductivityInterval | null> {
  const db = getDrizzleDb()
  const rows = await db
    .select()
    .from(productivityHours)
    .where(
      and(
        eq(productivityHours.personId, personId),
        isNull(productivityHours.endedAt),
        isNull(productivityHours.voidedAt),
      ),
    )
    .limit(1)
  return rows[0] ? toInterval(rows[0]) : null
}

export async function listOpenProductivityIntervals(): Promise<ProductivityInterval[]> {
  const db = getDrizzleDb()
  const rows = await db
    .select()
    .from(productivityHours)
    .where(and(isNull(productivityHours.endedAt), isNull(productivityHours.voidedAt)))
    .orderBy(productivityHours.startedAt)
  return rows.map(toInterval)
}

export async function listProductivityIntervalsByDateRange(
  fromDate: string,
  toDate: string,
  personIds?: readonly string[],
): Promise<ProductivityInterval[]> {
  if (!fromDate || !toDate) throw new Error("Rango de fechas inválido.")
  const ids = (personIds ?? []).filter((id) => id.trim().length > 0)
  const db = getDrizzleDb()
  const rows = await db
    .select()
    .from(productivityHours)
    .where(
      and(
        sql`${productivityHours.startedDate} >= ${fromDate}`,
        sql`${productivityHours.startedDate} <= ${toDate}`,
        isNull(productivityHours.voidedAt),
        ids.length > 0 ? sql`${productivityHours.personId} IN ${ids}` : undefined,
      ),
    )
    .orderBy(productivityHours.startedDate, productivityHours.startedAt)
  return rows.map(toInterval)
}

export async function openProductivityInterval(
  input: OpenProductivityIntervalInput,
): Promise<{ interval: ProductivityInterval; created: boolean }> {
  const personId = input.personId.trim()
  if (!personId) throw new Error("Falta la persona.")
  if (!input.actorUserId.trim()) throw new Error("Falta el usuario que activa el modo.")

  const now = isoNow(input.now)
  const today = toArgDate(now)
  const db = getDrizzleDb()
  const existing = await findOpenProductivityInterval(personId)
  if (existing) {
    // Same-day open interval = idempotent double click.
    if (existing.startedDate === today) return { interval: existing, created: false }
    // Leftover from a previous day: close it where it SHOULD have closed (not
    // now) and open today's. Without this the partial unique index blocks every
    // future activation and the duration would be measured against today.
    const endIso = endOfProductivityDayIso(existing.startedDate)
    await db
      .update(productivityHours)
      .set({ endedAt: endIso, closedReason: "auto_stale", updatedAt: endIso })
      .where(eq(productivityHours.id, existing.id))
  }

  await db.insert(productivityHours).values({
    id: randomUUID(),
    personId,
    startedDate: today,
    startedAt: now,
    endedAt: null,
    closedReason: null,
    source: "self",
    createdByUserId: input.actorUserId,
    createdAt: now,
    updatedAt: now,
    voidedAt: null,
  })
  const created = await findOpenProductivityInterval(personId)
  if (!created) throw new Error("No se pudo abrir el modo de horas de productividad.")
  return { interval: created, created: true }
}

export async function closeProductivityInterval(
  input: CloseProductivityIntervalInput,
): Promise<ProductivityInterval | null> {
  const personId = input.personId.trim()
  if (!personId) throw new Error("Falta la persona.")
  const open = await findOpenProductivityInterval(personId)
  if (!open) return null
  const nowDate = input.now ?? new Date()
  const now = nowDate.toISOString()
  // Hard 18:00 ART cutoff: a close requested after the window ends at the
  // cutoff, never at the click time (no invented evening minutes).
  const cutoffMs = Date.parse(endOfProductivityDayIso(open.startedDate))
  const startMs = Date.parse(open.startedAt)
  // +1 ms keeps the CHECK `ended_at > started_at` true for legacy rows that
  // started at/after the cutoff.
  const effectiveMs = Math.max(startMs + 1, Math.min(nowDate.getTime(), cutoffMs))
  const endedAt = new Date(effectiveMs).toISOString()
  const reason = nowDate.getTime() > cutoffMs ? "auto_day_end" : input.reason
  const db = getDrizzleDb()
  await db
    .update(productivityHours)
    .set({ endedAt, closedReason: reason, updatedAt: now })
    .where(eq(productivityHours.id, open.id))
  return { ...open, endedAt, closedReason: reason, updatedAt: now }
}

export async function closeStaleProductivityIntervals(
  todayDate: string,
): Promise<ProductivityInterval[]> {
  const db = getDrizzleDb()
  const rows = await db
    .select()
    .from(productivityHours)
    .where(
      and(
        isNull(productivityHours.endedAt),
        isNull(productivityHours.voidedAt),
        lt(productivityHours.startedDate, todayDate),
      ),
    )
    .orderBy(productivityHours.startedAt)
  const closed: ProductivityInterval[] = []
  for (const row of rows) {
    const cutoffMs = Date.parse(endOfProductivityDayIso(row.startedDate))
    const startMs = Date.parse(row.startedAt)
    // Legacy rows may start at/after the cutoff; keep the CHECK satisfied.
    const endMs = Math.max(startMs + 1, Number.isFinite(cutoffMs) ? cutoffMs : startMs + 1)
    const endIso = new Date(endMs).toISOString()
    await db
      .update(productivityHours)
      .set({ endedAt: endIso, closedReason: "auto_stale", updatedAt: endIso })
      .where(eq(productivityHours.id, row.id))
    closed.push({ ...toInterval(row), endedAt: endIso, closedReason: "auto_stale", updatedAt: endIso })
  }
  return closed
}


