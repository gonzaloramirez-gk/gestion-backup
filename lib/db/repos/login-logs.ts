/**
 * Login logs repository — every person login attempt with its outcome.
 *
 * `matched = 0` rows are the supervisor alert surface ("Sin emparejar"):
 * the email/name did not match any person, so the user entered with an
 * empty state and needs a manual link (design D8 — no separate alerts
 * table).
 */
import { randomUUID } from "node:crypto"
import type { Transaction } from "@libsql/client"

import { bumpWriteVersion, mutate, query, queryOne } from "../query"
import type { LoginLogRow } from "../schema"
import { captureEmployeeArrival, employeeWriteTransaction, closeEmployeeTransaction } from "./employee-late-warnings"
import { IP_RISK_LEVELS, type IpIntel, type IpRisk } from "@/lib/domain/ip-intel"

export type LoginLogInput = {
  personId: string | null
  email: string
  loggedInAt: string
  ip: string | null
  userAgent: string | null
  /** 1 = matched to a person; 0 = unknown user (supervisor alert). */
  matched: boolean
  /** Only live successful OAuth logins opt in; imports/tests never replay. */
  captureArrival?: boolean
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
  // ─── Inteligencia de IP (migración 108) — null = sin dato ────────────────
  /** IPinfo: país, ASN y organización/proveedor. */
  ipCountry: string | null
  ipAsn: string | null
  ipOrg: string | null
  /** ipwho.is (migración 126): segundo proveedor de geolocalización, en paralelo. */
  ipwhoCountry: string | null
  ipwhoAsn: string | null
  ipwhoOrg: string | null
  ipwhoLocation: string | null
  /** IPLogs: veredicto de VPN/proxy + traza de la consulta. */
  ipIsVpn: boolean | null
  ipIsProxy: boolean | null
  ipVerdict: string | null
  ipScore: number | null
  ipConfidence: number | null
  /** `type` de las señales que matchearon en IPLogs (vacío si no hubo dato). */
  ipSignals: string[]
  ipRequestId: string | null
  /** Clasificación final combinada: 'none' | 'suspicious' | 'vpn'. */
  ipRisk: IpRisk | null
}

/** 1/0/null → boolean/null, sin colapsar "sin dato" con "no". */
function toNullableBool(value: number | null): boolean | null {
  return value === null ? null : value === 1
}

/** Texto libre de la DB → `IpRisk`, o null si no es un nivel conocido. */
function toRisk(value: string | null): IpRisk | null {
  return value !== null && (IP_RISK_LEVELS as readonly string[]).includes(value) ? (value as IpRisk) : null
}

function parseSignals(value: string | null): string[] {
  if (!value) return []
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === "string") : []
  } catch {
    // Un JSON corrupto no debe romper la lectura del log.
    return []
  }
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
    ipCountry: row.ip_country,
    ipAsn: row.ip_asn,
    ipOrg: row.ip_org,
    ipwhoCountry: row.ipwho_country,
    ipwhoAsn: row.ipwho_asn,
    ipwhoOrg: row.ipwho_org,
    ipwhoLocation: row.ipwho_location,
    ipIsVpn: toNullableBool(row.ip_is_vpn),
    ipIsProxy: toNullableBool(row.ip_is_proxy),
    ipVerdict: row.ip_verdict,
    ipScore: row.ip_score,
    ipConfidence: row.ip_confidence,
    ipSignals: parseSignals(row.ip_signals),
    ipRequestId: row.ip_request_id,
    ipRisk: toRisk(row.ip_risk),
  }
}

export async function insertLog(input: LoginLogInput): Promise<LoginLog> {
  const id = randomUUID()
  const sql = `INSERT INTO login_logs (id, person_id, email, logged_in_at, ip, user_agent, matched)
               VALUES (?, ?, ?, ?, ?, ?, ?)`
  const args = [id, input.personId, input.email, input.loggedInAt, input.ip, input.userAgent, input.matched ? 1 : 0]
  let captured = false
  if (input.captureArrival && input.personId) {
    let tx: Transaction | undefined
    try {
      tx = await employeeWriteTransaction()
      await tx.execute({ sql, args })
      await captureEmployeeArrival(tx, { personId: input.personId, logId: id, at: input.loggedInAt })
      await tx.commit()
      bumpWriteVersion()
      captured = true
    } catch (error) {
      if (tx && !tx.closed) await tx.rollback()
      console.error("[employee-warning] Arrival capture failed; preserving login:", error)
    } finally {
      if (tx) closeEmployeeTransaction(tx)
    }
  }
  if (!captured) await mutate(`${sql} ON CONFLICT(id) DO NOTHING`, args)
  const row = await queryOne<LoginLogRow>("SELECT * FROM login_logs WHERE id = ?", [id])
  if (!row) throw new Error(`Login log ${id} could not be read after insert.`)
  return toLoginLog(row)
}

/** Best-effort geolocation enrichment (async, after the response). */
export async function updateLocation(id: string, location: string): Promise<void> {
  await mutate("UPDATE login_logs SET location = ? WHERE id = ?", [location, id])
}

/**
 * Enriquecimiento con la intel de IP combinada (async, después de la
 * respuesta). Best-effort como `updateLocation`: se escribe lo que cada
 * proveedor haya devuelto y `null` donde no hubo dato. La clasificación final
 * (`ip_risk`) se escribe siempre que haya intel.
 */
export async function updateIpIntel(id: string, intel: IpIntel): Promise<void> {
  await mutate(
    `UPDATE login_logs SET
       ip_country = ?, ip_asn = ?, ip_org = ?,
       ipwho_country = ?, ipwho_asn = ?, ipwho_org = ?, ipwho_location = ?,
       ip_is_vpn = ?, ip_is_proxy = ?, ip_verdict = ?, ip_score = ?, ip_confidence = ?,
       ip_signals = ?, ip_request_id = ?, ip_risk = ?
     WHERE id = ?`,
    [
      intel.ipinfo?.country ?? null,
      intel.ipinfo?.asn ?? null,
      intel.ipinfo?.org ?? null,
      intel.ipwhois?.country ?? null,
      intel.ipwhois?.asn ?? null,
      intel.ipwhois?.org ?? null,
      intel.ipwhois?.location ?? null,
      intel.iplogs ? (intel.iplogs.isVpn ? 1 : 0) : null,
      intel.iplogs ? (intel.iplogs.isProxy ? 1 : 0) : null,
      intel.iplogs?.verdict ?? null,
      intel.iplogs?.score ?? null,
      intel.iplogs?.confidence ?? null,
      intel.iplogs ? JSON.stringify(intel.iplogs.signals) : null,
      intel.iplogs?.requestId ?? null,
      intel.risk,
      id,
    ],
  )
}

/** Recent logins that matched no person — the supervisor alert list. */
export async function listUnmatched(limit = 50): Promise<LoginLog[]> {
  const rows = await query<LoginLogRow>(
    "SELECT * FROM login_logs WHERE matched = 0 ORDER BY logged_in_at DESC LIMIT ?",
    [limit],
  )
  return rows.map(toLoginLog)
}

/**
 * Últimos logins de una persona (nuevos primero), excluyendo opcionalmente
 * el log actual. Lo usan los detectores de cambio de IP/location (Fase
 * auto-notifications): comparan contra las 4 previas del mismo person,
 * ignorando la fila que está evaluando el after().
 */
export async function listRecentByPerson(personId: string, limit = 4, excludeId?: string): Promise<LoginLog[]> {
  const rows = excludeId
    ? await query<LoginLogRow>(
        `SELECT * FROM login_logs
         WHERE person_id = ? AND id != ?
         ORDER BY logged_in_at DESC LIMIT ?`,
        [personId, excludeId, limit],
      )
    : await query<LoginLogRow>(
        `SELECT * FROM login_logs
         WHERE person_id = ?
         ORDER BY logged_in_at DESC LIMIT ?`,
        [personId, limit],
      )
  return rows.map(toLoginLog)
}

/**
 * ¿La persona ya se logueó HOY antes de `loggedInAt`? El after() corre con el
 * log actual ya insertado, así que excluimos ese id y miramos si hay algún
 * login previo dentro de la MISMA jornada ART (el día ART empieza a las
 * 11:00 UTC = 08:00 ART). Lo usa el detector de login tardío: el late-login solo aplica
 * al PRIMER ingreso del día, no a los re-ingresos posteriores.
 */
export async function hasEarlierLoginToday(
  personId: string,
  loggedInAt: string,
  excludeId?: string,
): Promise<boolean> {
  const row = await queryOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM login_logs
     WHERE person_id = ? AND id != ? AND logged_in_at >= ? AND logged_in_at < ?`,
    [personId, excludeId ?? "", `${loggedInAt.slice(0, 10)}T11:00:00.000Z`, `${addDaysUTC(loggedInAt.slice(0, 10), 1)}T11:00:00.000Z`],
  )
  return (row?.n ?? 0) > 0
}

/** Login log joined with the person display name (null for unmatched). */
export type AccessLogEntry = LoginLog & {
  personName: string | null
  /** Google photo URL — null when unknown. */
  picture: string | null
}

/**
 * One person's access log for a day: the FIRST entry (the one the UI shows)
 * plus every other entry and the total count.
 */
export type AccessLogGroup = {
  personId: string | null
  personName: string | null
  email: string
  matched: boolean
  /** Google photo URL of the person — null when unknown. */
  picture: string | null
  /** First (earliest) access of the day — what the card shows. */
  first: AccessLogEntry
  /** All accesses of the day, ascending. */
  entries: AccessLogEntry[]
  total: number
}

/**
 * Access logs for the supervisor UI, grouped by person per ART day: the
 * first entry of the day is the headline, the rest are available for a
 * detail modal. "Sin emparejar" logins (personId null) group by email.
 *
 * `date` is an ART date "YYYY-MM-DD": logged_in_at is UTC, so the day
 * window is [date 00:00 ART, next day 00:00 ART) = [date 03:00 UTC,
 * next 03:00 UTC) — the same ART day the attendance mark uses, so a
 * morning login at 08:30/08:55 ART shows on the same day as its mark.
 */
export async function listAccessLogs(options: { date?: string; limit?: number } = {}): Promise<AccessLogGroup[]> {
  const { date, limit = 2000 } = options
  const rows = date
    ? await query<LoginLogRow & { person_name: string | null; person_picture: string | null }>(
        `SELECT l.*, p.display_name AS person_name, p.picture AS person_picture
         FROM login_logs l
         LEFT JOIN people p ON p.id = l.person_id
         WHERE l.logged_in_at >= ? AND l.logged_in_at < ?
         ORDER BY l.logged_in_at ASC
         LIMIT ?`,
        [`${date}T03:00:00.000Z`, `${addDaysUTC(date, 1)}T03:00:00.000Z`, limit],
      )
    : await query<LoginLogRow & { person_name: string | null; person_picture: string | null }>(
        `SELECT l.*, p.display_name AS person_name, p.picture AS person_picture
         FROM login_logs l
         LEFT JOIN people p ON p.id = l.person_id
         ORDER BY l.logged_in_at ASC
         LIMIT ?`,
        [limit],
      )

  // Group by (personId, ART day). personId null (unmatched) groups by email.
  const byKey = new Map<string, AccessLogEntry[]>()
  for (const row of rows) {
    const entry: AccessLogEntry = { ...toLoginLog(row), personName: row.person_name, picture: row.person_picture }
    const key = entry.personId ?? `email:${entry.email.toLowerCase()}`
    const list = byKey.get(key)
    if (list) list.push(entry)
    else byKey.set(key, [entry])
  }

  const groups: AccessLogGroup[] = []
  for (const entries of byKey.values()) {
    // Ascending already; first = earliest of the day.
    const first = entries[0]
    groups.push({
      personId: first.personId,
      personName: first.personName,
      email: first.email,
      matched: first.matched,
      picture: first.picture,
      first,
      entries,
      total: entries.length,
    })
  }
  // Most recent activity first.
  return groups.sort((a, b) => b.first.loggedInAt.localeCompare(a.first.loggedInAt))
}

/** "YYYY-MM-DD" + 1 day, naive arithmetic on the string (no TZ pitfalls). */
function addDaysUTC(dateISO: string, days: number): string {
  const [y, m, d] = dateISO.split("-").map(Number)
  const date = new Date(Date.UTC(y, m - 1, d))
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

export type LogPage = {
  logs: LoginLog[]
  total: number
}

/**
 * Historial PAGINADO de una persona: todos sus logins, del más reciente al
 * más antiguo. Devuelve la página pedida + el total (para la paginación).
 * Lo usa la ruta /asistencias/[personId].
 */
export async function listLogsByPerson(
  personId: string,
  options: { offset: number; limit: number },
): Promise<LogPage> {
  const totalRow = await queryOne<{ n: number }>(
    "SELECT COUNT(*) AS n FROM login_logs WHERE person_id = ?",
    [personId],
  )
  const rows = await query<LoginLogRow>(
    "SELECT * FROM login_logs WHERE person_id = ? ORDER BY logged_in_at DESC LIMIT ? OFFSET ?",
    [personId, options.limit, options.offset],
  )
  return { logs: rows.map(toLoginLog), total: Number(totalRow?.n ?? 0) }
}
