/**
 * Login logs repository — every person login attempt with its outcome.
 *
 * `matched = 0` rows are the supervisor alert surface ("Sin emparejar"):
 * the email/name did not match any person, so the user entered with an
 * empty state and needs a manual link (design D8 — no separate alerts
 * table).
 */
import { randomUUID } from "node:crypto"

import { mutate, query, queryOne } from "../query"
import type { LoginLogRow } from "../schema"

export type LoginLogInput = {
  personId: string | null
  email: string
  loggedInAt: string
  ip: string | null
  userAgent: string | null
  /** 1 = matched to a person; 0 = unknown user (supervisor alert). */
  matched: boolean
}

export type LoginLog = {
  id: string
  personId: string | null
  email: string
  loggedInAt: string
  ip: string | null
  location: string | null
  userAgent: string | null
  matched: boolean
}

function toLoginLog(row: LoginLogRow): LoginLog {
  return {
    id: row.id,
    personId: row.person_id,
    email: row.email,
    loggedInAt: row.logged_in_at,
    ip: row.ip,
    location: row.location,
    userAgent: row.user_agent,
    matched: row.matched === 1,
  }
}

export async function insertLog(input: LoginLogInput): Promise<LoginLog> {
  const id = randomUUID()
  await mutate(
    `INSERT INTO login_logs (id, person_id, email, logged_in_at, ip, user_agent, matched)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [id, input.personId, input.email, input.loggedInAt, input.ip, input.userAgent, input.matched ? 1 : 0],
  )
  const row = await queryOne<LoginLogRow>("SELECT * FROM login_logs WHERE id = ?", [id])
  if (!row) throw new Error(`Login log ${id} could not be read after insert.`)
  return toLoginLog(row)
}

/** Best-effort geolocation enrichment (async, after the response). */
export async function updateLocation(id: string, location: string): Promise<void> {
  await mutate("UPDATE login_logs SET location = ? WHERE id = ?", [location, id])
}

/** Recent logins that matched no person — the supervisor alert list. */
export async function listUnmatched(limit = 50): Promise<LoginLog[]> {
  const rows = await query<LoginLogRow>(
    "SELECT * FROM login_logs WHERE matched = 0 ORDER BY logged_in_at DESC LIMIT ?",
    [limit],
  )
  return rows.map(toLoginLog)
}

/** Login log joined with the person display name (null for unmatched). */
export type AccessLogEntry = LoginLog & {
  personName: string | null
}

/**
 * Access logs for the supervisor UI: every login (matched or not) with the
 * person's display name, for one ART day or the whole history.
 *
 * `date` is an ART date "YYYY-MM-DD": logged_in_at is UTC, so the day
 * boundary is 12:00 UTC (09:00 ART + 3h offset) — matches the session
 * expiry rule in lib/domain/date.ts.
 */
export async function listAccessLogs(options: { date?: string; limit?: number } = {}): Promise<AccessLogEntry[]> {
  const { date, limit = 100 } = options
  if (date) {
    const rows = await query<LoginLogRow & { person_name: string | null }>(
      `SELECT l.*, p.display_name AS person_name
       FROM login_logs l
       LEFT JOIN people p ON p.id = l.person_id
       WHERE l.logged_in_at >= ? AND l.logged_in_at < ?
       ORDER BY l.logged_in_at DESC
       LIMIT ?`,
      [`${date}T12:00:00.000Z`, `${addDaysUTC(date, 1)}T12:00:00.000Z`, limit],
    )
    return rows.map((row) => ({ ...toLoginLog(row), personName: row.person_name }))
  }
  const rows = await query<LoginLogRow & { person_name: string | null }>(
    `SELECT l.*, p.display_name AS person_name
     FROM login_logs l
     LEFT JOIN people p ON p.id = l.person_id
     ORDER BY l.logged_in_at DESC
     LIMIT ?`,
    [limit],
  )
  return rows.map((row) => ({ ...toLoginLog(row), personName: row.person_name }))
}

/** "YYYY-MM-DD" + 1 day, naive arithmetic on the string (no TZ pitfalls). */
function addDaysUTC(dateISO: string, days: number): string {
  const [y, m, d] = dateISO.split("-").map(Number)
  const date = new Date(Date.UTC(y, m - 1, d))
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}
