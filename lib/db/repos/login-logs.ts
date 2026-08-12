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
