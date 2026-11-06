/**
 * Slack notifications for new task assignments — a best-effort side effect
 * of the assignment flow.
 *
 * Design rules (product spec):
 * - Fires ONLY on weekdays (Mon–Fri) between 10:00 and 17:00
 *   America/Argentina/Buenos_Aires. Night/weekend assignments stay silent
 *   (tasks are often assigned ahead of time outside work hours).
 * - ONE message per person with the number of tasks actually INSERTED for
 *   them in this action (skipped duplicates never notify).
 * - FULLY fail-open: any error (network, Slack API, missing token, missing
 *   email, unknown person) is caught and logged — never thrown into the
 *   assignment flow. A Slack failure must never block the assignment.
 * - No token (SLACK_BOT_TOKEN unset/empty) = silent skip (debug log), so
 *   dev/test environments work normally.
 */
import { getAppUrl } from "@/lib/app-url"
import { getPersonById } from "@/lib/db/repos/people-switch"
import { recordAssignNotified } from "@/lib/db/repos/slack-assign-state-switch"
import { todayISO } from "@/lib/domain/date"
import type { WarningDelivery } from "@/lib/db/repos/employee-late-warnings"

/** Outcome-returning employee DM; deliberately NOT gated by assignment hours. */
export async function sendEmployeeWarningDm(email: string | null, message: string): Promise<WarningDelivery> {
  const token = process.env.SLACK_BOT_TOKEN?.trim()
  if (!token || !email) return { status: "failed", error: !token ? "missing-token" : "missing-email" }
  let posting = false
  try {
    const lookup = await fetch(`${SLACK_API_BASE}/users.lookupByEmail?email=${encodeURIComponent(email)}`, {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000),
    })
    const user = await lookup.json() as { ok?: boolean; user?: { id?: string }; error?: string }
    if (!lookup.ok || !user.ok || !user.user?.id) return { status: "failed", error: user.error ?? "lookup-failed" }
    posting = true
    const response = await fetch(`${SLACK_API_BASE}/chat.postMessage`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ channel: user.user.id, text: message }), signal: AbortSignal.timeout(8000),
    })
    const result = await response.json() as { ok?: boolean; channel?: string; ts?: string; error?: string }
    if (result.ok === false) return { status: "failed", error: result.error ?? "slack-rejected" }
    if (response.ok && result.ok === true && result.channel && result.ts) return { status: "sent", channel: result.channel, ts: result.ts }
    return { status: "uncertain", error: "incomplete-slack-confirmation" }
  } catch (error) {
    return { status: posting ? "uncertain" : "failed", error: error instanceof Error ? error.message : "network-error" }
  }
}

/** Slack DM "channel" for a person (their Slack user id). */
const SLACK_API_BASE = "https://slack.com/api"

/** New-assignment counts per person (personId -> rows inserted this action). */
export type AssignedCounts = Record<string, number>

/**
 * Current hour (0-23) of `now` in Argentina, via the Intl API — no extra
 * dependencies. America/Argentina/Buenos_Aires is UTC-3 year-round (no DST).
 */
export function argHour(now: Date): number {
  const hour = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Argentina/Buenos_Aires",
    hour: "2-digit",
    hourCycle: "h23",
  }).format(now)
  return Number.parseInt(hour, 10)
}

/** Weekday (0 = Sunday … 6 = Saturday) of `now` in Argentina. */
export function argWeekday(now: Date): number {
  const short = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Argentina/Buenos_Aires",
    weekday: "short",
  }).format(now)
  return { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[short] ?? -1
}

/** Notify window: Mon–Fri, 10:00 up to (not including) 17:00 Argentina. */
export function isNotifyWindow(now: Date = new Date()): boolean {
  const weekday = argWeekday(now)
  if (weekday < 1 || weekday > 5) return false
  const hour = argHour(now)
  return hour >= 10 && hour < 17
}

/**
 * Friendly assignment message — EXACT product copy (Spanish, voseo).
 * Pluralizes: 1 tarea nueva asignada / N tareas nuevas asignadas.
 */
export function buildAssignmentMessage(personName: string, count: number): string {
  const noun = count === 1 ? "1 tarea nueva asignada" : `${count} tareas nuevas asignadas`
  return `¡Hola ${personName}! 🙌 Tenés ${noun} en Gestión. La podes ver desde aca: ${misTareasLink()}`
}

/**
 * Absolute link to the employee area. Uses APP_URL so the same code points to
 * the current deployment (the old hardcoded tracker-gk.vercel.app link kept
 * sending people to the deprecated app after the cutover).
 */
function misTareasLink(): string {
  const base = (getAppUrl() ?? "https://gestion-gk.vercel.app").replace(/\/+$/, "")
  return `<${base}/mis-tareas>`
}

/**
 * Banco de variantes cortas para la 2da asignación del día en adelante —
 * sin volver a saludar. Se rota por índice (followups ya enviados % total).
 */
export function buildFollowupMessage(count: number, variantIndex: number): string {
  const link = misTareasLink()
  const qty = count === 1 ? "1 tarea nueva" : `${count} tareas nuevas`
  const templates = [
    `Se te ha asignado ${count === 1 ? "una nueva tarea" : `${count} tareas nuevas`} en Gestión. La podes ver desde aca: ${link}`,
    count === 1
      ? `Se te ha asignado 1 tarea nueva más en Gestión. La podes ver desde aca: ${link}`
      : `Se te han asignado ${qty} en Gestión. La podes ver desde aca: ${link}`,
    `Tenés ${qty} más en Gestión. La podes ver desde aca: ${link}`,
    `Te sumaron ${qty} en Gestión. La podes ver desde aca: ${link}`,
  ]
  const safe = Number.isFinite(variantIndex) && variantIndex > 0 ? Math.floor(variantIndex) : 0
  return templates[safe % templates.length]
}

export type NotifyAssignedTasksOptions = {
  /** Injectable clock for the 10 AM gate (tests). Defaults to `new Date()`. */
  now?: Date
}

/**
 * Deliver one Slack DM per person with > 0 new assignments.
 *
 * Resolution chain per person: people.google_email -> users.lookupByEmail
 * (user.id = DM channel) -> chat.postMessage. Any missing link in the chain
 * (unknown person, no email, Slack user not found) skips that person with a
 * warning; any thrown error is caught and logged. NEVER throws.
 */
export async function notifyAssignedTasks(
  counts: AssignedCounts,
  options: NotifyAssignedTasksOptions = {},
): Promise<void> {
  const token = process.env.SLACK_BOT_TOKEN?.trim()
  if (!token) {
    console.debug("[slack] SLACK_BOT_TOKEN not set — notifications skipped.")
    return
  }
  const personIds = Object.keys(counts).filter((id) => (counts[id] ?? 0) > 0)
  if (personIds.length === 0) return
  if (!isNotifyWindow(options.now ?? new Date())) return

  try {
    for (const personId of personIds) {
      try {
        await notifyPerson(token, personId, counts[personId])
      } catch (error) {
        console.error(`[slack] Failed to notify person ${personId}:`, error)
      }
    }
  } catch (error) {
    console.error("[slack] Unexpected error in notifyAssignedTasks:", error)
  }
}

async function notifyPerson(token: string, personId: string, count: number): Promise<void> {
  const person = await getPersonById(personId)
  if (!person) {
    console.warn(`[slack] Person ${personId} not found — skipped.`)
    return
  }
  const email = person.googleEmail
  if (!email) {
    console.warn(`[slack] Person ${personId} (${person.displayName}) has no google_email — skipped.`)
    return
  }

  const slackUserId = await lookupSlackUser(token, email)
  if (!slackUserId) return // already warned inside the lookup

  const name = person.givenName && person.familyName
    ? `${person.givenName} ${person.familyName}`
    : person.displayName

  // Saludo UNA vez por día; después variantes cortas rotando. Si el estado
  // falla (BD caída), fallback a saludar — fail-open como el resto del flujo.
  let text: string
  try {
    const state = await recordAssignNotified(person.id, todayISO())
    text = state.greetedBefore
      ? buildFollowupMessage(count, state.followupIndex)
      : buildAssignmentMessage(name, count)
  } catch (error) {
    console.warn(`[slack] assign-state failed for ${personId}, greeting fallback:`, error)
    text = buildAssignmentMessage(name, count)
  }
  await postMessage(token, slackUserId, text)
}

/** Resolve a corporate email to a Slack user id (the DM channel). */
async function lookupSlackUser(token: string, email: string): Promise<string | null> {
  const response = await fetch(`${SLACK_API_BASE}/users.lookupByEmail`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Bearer ${token}`,
    },
    body: new URLSearchParams({ email }).toString(),
  })
  const payload = (await response.json()) as { ok: boolean; user?: { id: string }; error?: string }
  if (!payload.ok || !payload.user?.id) {
    console.warn(
      `[slack] users.lookupByEmail failed for ${email}: ok=${String(payload.ok)}, error=${payload.error ?? "missing user"}`,
    )
    return null
  }
  return payload.user.id
}

/** Send one DM. Slack API errors (ok:false) are logged, never thrown. */
async function postMessage(token: string, channel: string, text: string): Promise<void> {
  const response = await fetch(`${SLACK_API_BASE}/chat.postMessage`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ channel, text, mrkdwn: true }),
  })
  const payload = (await response.json()) as { ok: boolean; error?: string }
  if (!payload.ok) {
    console.warn(`[slack] chat.postMessage failed (channel ${channel}): ${payload.error ?? "unknown error"}`)
  }
}

/**
 * DM de Slack a VARIOS destinatarios resueltos por email (alertas a
 * supervisores/PM). Los emails NO son únicos a propósito: instancias de test
 * pueden compartir cuenta de Slack — se dedupea por SLACK USER ID resuelto,
 * así dos personas con el mismo email reciben UN solo DM. Cada fallo
 * (lookup, post) se loguea y nunca lanza.
 */
export async function sendSlackDm(token: string, emails: string[], text: string): Promise<void> {
  const seenChannels = new Set<string>()
  const uniqueEmails = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter((e) => e !== ""))]
  for (const email of uniqueEmails) {
    try {
      const slackUserId = await lookupSlackUser(token, email)
      if (!slackUserId) continue
      if (seenChannels.has(slackUserId)) continue
      seenChannels.add(slackUserId)
      await postMessage(token, slackUserId, text)
    } catch (error) {
      console.error(`[slack] gap alert to ${email} failed:`, error)
    }
  }
}
