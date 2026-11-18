/**
 * "Horas de productividad" — switch orchestration.
 *
 * Kept out of the server action so the rules are testable without cookies:
 * - only an allowlisted person can turn the mode on (S1/S10);
 * - activation is forward-only and stores `started_at` from the server (S8);
 * - both edges notify the cell supervisors (L7);
 * - turning it off closes the interval, never deletes it (S2).
 */
import { toArgDate } from "@/lib/domain/date"
import { declaredProductivitySeconds, endOfArtDayIso } from "@/lib/domain/productivity-hours"
import { getPersonById } from "@/lib/db/repos/people-switch"
import {
  closeProductivityInterval,
  findOpenProductivityInterval,
  isProductivityMember,
  listProductivityIntervalsByDateRange,
  openProductivityInterval,
  type ProductivityInterval,
} from "@/lib/db/repos/productivity-hours-switch"
import { notifyProductivityToggle } from "./productivity-hours-notify"

export type ProductivitySwitchState = {
  /** Person is on the PM-managed allowlist. */
  enabled: boolean
  active: boolean
  startedAt: string | null
  /** Declared seconds today (union, open interval clamped to now). */
  todaySeconds: number
}

export type ProductivityToggleResult =
  | { ok: true; interval: ProductivityInterval; created: boolean }
  | { ok: false; error: string }

/** Self-activation has no `users.id`; the audit column records the person. */
function selfActor(personId: string): string {
  return `person:${personId}`
}

export async function getProductivitySwitchState(
  personId: string,
  now: Date = new Date(),
): Promise<ProductivitySwitchState> {
  const person = await getPersonById(personId)
  const enabled = await isProductivityMember({ personId, email: person?.googleEmail ?? null })
  if (!enabled) return { enabled: false, active: false, startedAt: null, todaySeconds: 0 }

  const open = await findOpenProductivityInterval(personId)
  const nowIso = now.toISOString()
  const today = toArgDate(nowIso)
  const intervals = await listProductivityIntervalsByDateRange(today, today, [personId])
  const nowMs = now.getTime()
  const windows = intervals.map((interval) => {
    const fromMs = Date.parse(interval.startedAt)
    const dayEndMs = Date.parse(endOfArtDayIso(interval.startedDate))
    const toMs = interval.endedAt
      ? Date.parse(interval.endedAt)
      : Math.min(nowMs, Number.isFinite(dayEndMs) ? dayEndMs : nowMs)
    return { fromMs, toMs }
  })
  return {
    enabled: true,
    active: open !== null,
    startedAt: open?.startedAt ?? null,
    todaySeconds: Math.round(declaredProductivitySeconds(windows)),
  }
}

export async function activateProductivityHours(
  personId: string,
  now: Date = new Date(),
): Promise<ProductivityToggleResult> {
  const person = await getPersonById(personId)
  const enabled = await isProductivityMember({ personId, email: person?.googleEmail ?? null })
  if (!enabled) {
    return { ok: false, error: "No estás habilitado para Horas de productividad." }
  }
  const { interval, created } = await openProductivityInterval({
    personId,
    actorUserId: selfActor(personId),
    now,
  })
  if (created) {
    await notifyProductivityToggle({
      personId,
      intervalId: interval.id,
      event: "started",
      startedAt: interval.startedAt,
      at: now.toISOString(),
    })
  }
  return { ok: true, interval, created }
}

export async function deactivateProductivityHours(
  personId: string,
  now: Date = new Date(),
): Promise<ProductivityToggleResult> {
  const closed = await closeProductivityInterval({
    personId,
    actorUserId: selfActor(personId),
    reason: "user",
    now,
  })
  if (!closed) return { ok: false, error: "El modo no estaba activo." }
  await notifyProductivityToggle({
    personId,
    intervalId: closed.id,
    event: "ended",
    startedAt: closed.startedAt,
    at: closed.endedAt ?? now.toISOString(),
    reason: "user",
  })
  return { ok: true, interval: closed, created: false }
}
