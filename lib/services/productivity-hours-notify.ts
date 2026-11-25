/**
 * Notifications for the "Horas de productividad" switch.
 *
 * Product decision (L7): the supervisor must know BOTH edges of the interval —
 * when the person turns the mode on and when they turn it off. In-app for every
 * cell supervisor (and the PM, read-only), Slack DM only to supervisors with a
 * configured email, mirroring the bache channels: the PM never gets the DM.
 *
 * Idempotency: the unique key carries the interval id and the event, so a
 * retried request never duplicates the row, and "started" and "ended" are two
 * distinct signals of the same interval.
 */
import { toArgDate, toArgTime } from "@/lib/domain/date"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch"
import { getPersonById } from "@/lib/db/repos/people-switch"
import { listSupervisorsByCelula } from "@/lib/db/repos/users-switch"
import {
  cellSupervisorTargets,
  notify,
  type NotificationTarget,
} from "@/lib/services/notifications"
import { sendSlackDm } from "@/lib/services/slack-notifications"

export type ProductivityToggleEvent = "started" | "ended"

export type ProductivityToggleNotifyInput = {
  personId: string
  intervalId: string
  event: ProductivityToggleEvent
  /** ISO start of the interval. */
  startedAt: string
  /** ISO moment of the event (server time). */
  at: string
  /** Why it closed: user | auto_day_end | revoked | auto_stale (ended only). */
  reason?: string | null
  /**
   * `false` = in-app only, no Slack DM. Used by the automatic sweep: an
   * interval forgotten on a previous day is information for the supervisor, not
   * a reason to ping a phone at 09:00.
   */
  slack?: boolean
}

export type ProductivityToggleNotifyResult = {
  notified: number
  slackSent: number
}

function minutesBetween(fromIso: string, toIso: string): number {
  const from = Date.parse(fromIso)
  const to = Date.parse(toIso)
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return 0
  return Math.round((to - from) / 60_000)
}

export function buildProductivityToggleMessage(input: {
  displayName: string
  event: ProductivityToggleEvent
  at: string
  startedAt: string
  reason?: string | null
}): string {
  const hour = toArgTime(new Date(input.at))
  if (input.event === "started") {
    return `🕒 ${input.displayName} activó Horas de productividad a las ${hour}. Los baches de ese tramo no se cuentan.`
  }
  const minutes = minutesBetween(input.startedAt, input.at)
  const closedBy =
    input.reason === "auto_day_end" || input.reason === "auto_stale"
      ? " (cierre automático de fin de día)"
      : input.reason === "revoked"
        ? " (dado de baja por el PM)"
        : ""
  return `⏹️ ${input.displayName} desactivó Horas de productividad a las ${hour}: ${minutes} min${closedBy}.`
}

/**
 * Notifies the person's cell supervisors (and the PM in-app only).
 * A closed interval id is unique per activation, so both events share the
 * person/interval identity without colliding.
 */
export async function notifyProductivityToggle(
  input: ProductivityToggleNotifyInput,
): Promise<ProductivityToggleNotifyResult> {
  const person = await getPersonById(input.personId)
  const displayName = person?.displayName ?? person?.canonicalName ?? input.personId
  const artDate = toArgDate(input.startedAt)

  const roster = await listMembersGlobalWithPerson()
  const cells = new Set<string>()
  for (const member of roster) {
    if (member.personId === input.personId && member.celula) cells.add(member.celula)
  }

  let targets = await cellSupervisorTargets(input.personId)
  if (!targets) {
    const supervisors: NotificationTarget[] = []
    for (const celula of cells) {
      for (const supervisor of await listSupervisorsByCelula(celula)) {
        supervisors.push({ userId: supervisor.id })
      }
    }
    // S15: the PM is always a target (read-only in-app), even for a cell with
    // no supervisors loaded: a signal nobody receives is not a signal.
    supervisors.push({ role: "pm" })
    targets = supervisors
  }

  const created = await notify({
    type: "productivity-hours",
    severity: "info",
    uniqueKey: `productivity-hours:${input.intervalId}:${input.event}`,
    metadata: {
      memberName: displayName,
      personId: input.personId,
      celula: [...cells][0] ?? null,
      date: artDate,
      event: input.event,
      hourART: toArgTime(new Date(input.at)),
      startedAt: input.startedAt,
      reason: input.reason ?? null,
      minutes: minutesBetween(input.startedAt, input.at),
    },
    targets,
  })
  // Same rule as the bache channels: a signal that already existed does not
  // re-send Slack (a retry must never spam the supervisor twice).
  if (created === 0) return { notified: 0, slackSent: 0 }
  if (input.slack === false) return { notified: created, slackSent: 0 }

  const token = process.env.SLACK_BOT_TOKEN?.trim()
  const emails = new Set<string>()
  for (const celula of cells) {
    for (const supervisor of await listSupervisorsByCelula(celula)) {
      if (supervisor.role !== "supervisor") continue
      const email = supervisor.slackEmail?.trim()
      if (email) emails.add(email)
    }
  }
  if (!token || emails.size === 0) return { notified: created, slackSent: 0 }

  await sendSlackDm(
    token,
    [...emails],
    buildProductivityToggleMessage({
      displayName,
      event: input.event,
      at: input.at,
      startedAt: input.startedAt,
      reason: input.reason,
    }),
  )
  return { notified: created, slackSent: emails.size }
}
