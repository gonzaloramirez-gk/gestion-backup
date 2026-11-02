/**
 * PeopleForce service — sync 1–2x/day of official leaves (holidays-pattern
 * clone, D5) with person-scoped mirror and one-time matching at ingest (D4).
 * Invariant rules:
 *
 * - REQ-1 (officiality): approvals state "approved" for BOTH 333401
 *   (Lopez Sofia, fixed for every celula) AND the PF supervisor of the
 *   employee's OWN celula (PF_CELL_SUPERVISOR_IDS); 331174 NEVER counts; any
 *   leave_type (including sick leave). The leave's own state is NOT consulted
 *   on purpose: the global state stays "pending" while Pamela approves, and
 *   the LOCKED rule says Pamela does not count (user decision 2026-09-08,
 *   per-celula refinement 2026-09-14).
 * - REQ-2 (refresh): day-marker ART in peopleforce_sync_meta; lazy ensure on
 *   reads (listAllTimeOff, assignTasks) closes the morning race.
 * - REQ-3 (window): upsert by PF id inside today−7d → today+60d; cleanup
 *   of rows leaving the window. NEVER writes to time_off.
 * - REQ-4 (matching): employee.email → people.google_email (COLLATE NOCASE) →
 *   person → member (getMemberByPersonGlobal, 1-row rule); fallback
 *   normalizePersonName → getPersonByCanonical; miss → peopleforce_unmatched
 *   and the sync continues. The cheap pre-filter only requires Lopez approval
 *   + window overlap, so a leave is NEVER dropped before matching: after the
 *   match resolves the owner celula (users.celula), the cell-specific check
 *   decides. Matched but wrong-supervisor → skipped (cleanup removes stale
 *   rows); unmatched → reported.
 * - API contract: leave_requests GET with X-API-KEY header (server-only),
 *   starts_on/ends_on window, 8s timeout. Complete v3 pagination is bounded
 *   to 20 pages / 1000 leave records; never apply a partial snapshot.
 *
 * Fail-open: no key or fetch error → warn + serve stale, never throws
 * to the UI (D5).
 */
import type { StoredMember } from "@/lib/db/repos/members-switch"
import { getMemberByPersonGlobal, listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch"
import { getPersonByCanonical, getPersonByEmail } from "@/lib/db/repos/people-switch"
import {
  deletePeopleForceLeavesExceptNotIn,
  deletePeopleForceLeavesOutsideWindow,
  deletePeopleForceUnmatched,
  getPeopleForceLeavesByRange,
  getPeopleForceMeta,
  listCancelledPfLeaveIds,
  listOfficialOnDate,
  setPeopleForceMeta,
  upsertPeopleForceLeaves,
  upsertPeopleForceUnmatched,
  type PeopleForceLeaveInput,
} from "@/lib/db/repos/peopleforce-switch"
import { getUserById } from "@/lib/db/repos/users-switch"
import { normalizePersonName } from "@/lib/domain/person"
import { addDays, daysFromNow, isISODate, toArgWeekday, todayISO } from "@/lib/domain/date"
import { isShortLeaveType, type PfLeaveDetail, type TimeOffEntry } from "@/lib/domain/timeoff"

/** Lopez Sofia — fixed approver for every celula (REQ-1). */
export const PF_FIXED_APPROVER_ID = 333401
export const PF_NEVER_COUNTS_APPROVER_ID = 331174
/**
 * PF approver id of each celula's supervisor, keyed by owner celula name
 * (users.celula, see scripts/seed-team-xlsx.ts). A leave is official only
 * with this supervisor (of the employee's OWN celula) plus Lopez approved.
 */
export const PF_CELL_SUPERVISOR_IDS: Record<string, number> = {
  "Celula 1": 333509, // Antonella Rossi
  "Celula 2": 333471, // Martin Costa
  "Celula 3": 333476, // Diego Ortino
  "Celula 4": 333413, // Iara Aguilar
  "Celula 5": 709322, // Gonzalo Ramirez
  "Celula 6": 333408, // Sofia Lobello
  "Celula 7": 333897, // Eliana Loza
}
/** Single-request fetch budget for the daily PeopleForce call. */
export const PF_FETCH_TIMEOUT_MS = 8_000
export const PF_SYNC_META_LAST_SYNC = "last_sync"
export const PF_API_URL = "https://app.peopleforce.io/api/public/v3/leave_requests"
/** Ventana del sync: today−7d → today+60d (REQ-3). */
export const PF_LOOKBACK_DAYS = 7
export const PF_LOOKAHEAD_DAYS = 60

export type PeopleForceDeps = {
  fetchJson?: (url: string) => Promise<unknown>
}

export type PfApproval = { id: number; fullName: string; state: string }

export type PfAttachment = { filename: string; url: string; expires_at: string }

/**
 * Approval helper: the given approver id holds state "approved".
 * 331174 is never queried here on purpose (it NEVER counts).
 */
function isApprovedBy(approvals: Array<Pick<PfApproval, "id" | "state">>, id: number): boolean {
  return approvals.some((a) => a.id === id && a.state === "approved")
}

/**
 * Cheap pre-filter (no celula context yet): Lopez approved. The full
 * officiality check runs after matching resolves the owner celula, so every
 * potentially-official leave reaches matching (no silent drop).
 */
export function isLopezApproved(approvals: Array<Pick<PfApproval, "id" | "state">>): boolean {
  return isApprovedBy(approvals, PF_FIXED_APPROVER_ID)
}

/** PF supervisor id for a celula name (users.celula), or undefined when unknown. */
export function supervisorIdForCelula(celula: string | null | undefined): number | undefined {
  if (!celula) return undefined
  return PF_CELL_SUPERVISOR_IDS[celula]
}

/**
 * Cell-specific officiality (REQ-1, user rule 2026-09-14): the leave is
 * official if and only if its approvals hold "approved" for 333401 (Lopez)
 * AND for the PF supervisor of the employee's OWN celula. Unknown/null
 * celula → never official. 331174 is never consulted and the leave's own
 * state is ignored: a leave with both internal approvals is official even
 * when its global state is still "pending" because Pamela (external) has
 * not approved. pending/rejected/missing of either internal approver →
 * not official.
 */
export function isOfficialLeaveForCelula(
  approvals: Array<Pick<PfApproval, "id" | "state">>,
  celula: string | null | undefined,
): boolean {
  const supervisorId = supervisorIdForCelula(celula)
  if (supervisorId === undefined) return false
  return isApprovedBy(approvals, PF_FIXED_APPROVER_ID) && isApprovedBy(approvals, supervisorId)
}

/**
 * Legacy context-free wrapper (kept for tests and callers without celula
 * context): Lopez approved AND any celula supervisor approved. The sync
 * enforces the stricter cell-specific check after matching.
 */
export function isOfficialLeave(approvals: Array<Pick<PfApproval, "id" | "state">>): boolean {
  return (
    isApprovedBy(approvals, PF_FIXED_APPROVER_ID) &&
    Object.values(PF_CELL_SUPERVISOR_IDS).some((id) => isApprovedBy(approvals, id))
  )
}

export type NormalizedLeave = {
  /** PF leave id como string (PK del espejo). */
  id: string
  employeeEmail: string
  employeeName: string
  leaveType: string
  leaveState: string
  startsOn: string
  endsOn: string
  halfDay: "morning" | "afternoon" | null
  /** Context-free candidate flag (Lopez + any celula supervisor); the sync refines it per celula. */
  official: boolean
  /** Comentario del payload real, tal cual (puede traer \r\n). */
  comment: string
  /** Array COMPLETO de aprobaciones (sin filtrar: Pamela se excluye al mostrar). */
  approvals: PfApproval[]
  /** Adjuntos del payload real [{filename, url, expires_at}]. */
  attachments: PfAttachment[]
}

/**
 * Normaliza el payload REAL de PeopleForce (raíz `data[]`; `entries[]` por día
 * con `amount` 0.0/1.0/2.0 y `starts_at`/`ends_at` null en el fixture). El
 * rango se toma de starts_on/ends_on del request (D2); halfDay se deriva de
 * entries[] solo si traen starts_at/ends_at (morning/afternoon), null si no.
 */
export function normalizeLeaveRequests(payload: unknown): NormalizedLeave[] {
  const root = payload as { data?: unknown; entries?: unknown }
  const items = Array.isArray(root?.data) ? root.data : Array.isArray(root?.entries) ? root.entries : []
  return items.map((raw) => {
    const item = raw as {
      id: number | string
      employee?: { first_name?: string; last_name?: string; email?: string }
      leave_type?: string
      state?: string
      starts_on?: string
      ends_on?: string
      comment?: string | null
      entries?: Array<{ starts_at?: string | null; ends_at?: string | null }>
      approvals?: Array<{ state?: string; assigned_to?: { id?: number; full_name?: string } }>
      attachments?: Array<{ filename?: string; url?: string; expires_at?: string }>
    }
    const approvals: PfApproval[] = (item.approvals ?? [])
      .filter((a) => typeof a?.assigned_to?.id === "number")
      .map((a) => ({ id: a.assigned_to!.id as number, fullName: a.assigned_to?.full_name ?? "", state: a.state ?? "" }))
    const attachments: PfAttachment[] = Array.isArray(item.attachments)
      ? item.attachments
          .filter((a) => typeof a?.filename === "string" && typeof a?.url === "string")
          .map((a) => ({ filename: a.filename as string, url: a.url as string, expires_at: a.expires_at ?? "" }))
      : []
    const entries = item.entries ?? []
    const hasMorning = entries.some((e) => e.starts_at != null && e.starts_at !== "")
    const hasAfternoon = entries.some((e) => e.ends_at != null && e.ends_at !== "")
    const halfDay: NormalizedLeave["halfDay"] = hasMorning ? "morning" : hasAfternoon ? "afternoon" : null
    return {
      id: String(item.id),
      employeeEmail: item.employee?.email ?? "",
      employeeName: `${item.employee?.first_name ?? ""} ${item.employee?.last_name ?? ""}`.trim(),
      leaveType: item.leave_type ?? "",
      leaveState: item.state ?? "",
      startsOn: item.starts_on ?? "",
      endsOn: item.ends_on ?? "",
      halfDay,
      official: isOfficialLeave(approvals),
      comment: item.comment ?? "",
      approvals,
      attachments,
    }
  })
}

/** Reject error bodies and partial pages before any destructive mirror cleanup. */
export function validatePeopleForceSnapshot(payload: unknown, expected?: { page: number; pages: number; count: number }): void {
  if (!payload || typeof payload !== "object") throw new Error("Invalid PeopleForce snapshot")
  const root = payload as Record<string, unknown>
  if (!Array.isArray(root.data) || root.error || root.errors) throw new Error("Invalid PeopleForce snapshot shape")
  const links = root.links as Record<string, unknown> | undefined
  if (links?.next) throw new Error("Incomplete PeopleForce snapshot pagination")
  const meta = root.metadata as Record<string, unknown> | undefined
  const pagination = meta?.pagination as Record<string, unknown> | undefined
  if (!pagination || ["page", "pages", "count", "items"].some(key => typeof pagination[key] !== "number" || !Number.isInteger(pagination[key]) || Number(pagination[key]) < 0))
    throw new Error("Missing or invalid PeopleForce pagination metadata")
  {
    const pages = Number(pagination.pages)
    const page = Number(pagination.page)
    const total = Number(pagination.count)
    const items = Number(pagination.items)
    const complete = expected
      ? page === expected.page && pages === expected.pages && total === expected.count && root.data.length > 0
      : (pages === 1 || (pages === 0 && root.data.length === 0)) && (page === 1 || (page === 0 && pages === 0)) && total === root.data.length
    if (!Number.isFinite(pages) || !Number.isFinite(page) || !Number.isFinite(total) || !complete || items !== root.data.length || (!expected && (pagination.next_page || pagination.next)))
      throw new Error("Incomplete PeopleForce snapshot pagination")
  }
  const ids = new Set<string>()
  for (const raw of root.data) {
    if (!raw || typeof raw !== "object") throw new Error("Invalid PeopleForce leave")
    const item = raw as Record<string, unknown>
    if (!(typeof item.id === "string" || typeof item.id === "number") || !isISODate(String(item.starts_on ?? "")) || !isISODate(String(item.ends_on ?? "")) || String(item.starts_on) > String(item.ends_on) || !Array.isArray(item.approvals) || !item.employee || typeof item.employee !== "object")
      throw new Error("Invalid PeopleForce leave shape")
    const id = String(item.id)
    if (!id || ids.has(id)) throw new Error("Duplicate or empty PeopleForce leave id")
    ids.add(id)
    for (const approval of item.approvals) {
      const assigned = approval?.assigned_to
      if (!approval || typeof approval.state !== "string" || !assigned || typeof assigned.id !== "number")
        throw new Error("Invalid PeopleForce approval shape")
    }
    if (item.entries !== undefined && (!Array.isArray(item.entries) || item.entries.some(entry => !entry || typeof entry !== "object")))
      throw new Error("Invalid PeopleForce entries shape")
  }
}

/** Fetch v3 pages completely before touching the mirror; never trust a partial result. */
async function fetchCompletePeopleForceSnapshot(fetchJson: NonNullable<PeopleForceDeps["fetchJson"]>, url: string): Promise<unknown> {
  const first = await fetchJson(url)
  const root = first as { data?: unknown[]; metadata?: { pagination?: Record<string, unknown> } }
  const pagination = root?.metadata?.pagination
  if (!pagination) throw new Error("Missing PeopleForce pagination metadata")
  const pages = Number(pagination.pages)
  if (pages <= 1) { validatePeopleForceSnapshot(first); return first }
  const count = Number(pagination?.count)
  // Bound API load and after-response work. Invalid/custom shapes fail closed.
  if (!Number.isInteger(pages) || pages > 20 || !Number.isInteger(count) || count <= 0 || count > 1000)
    throw new Error("PeopleForce pagination exceeds safe bounds")
  const all: unknown[] = []
  const seen = new Set<string>()
  const started = Date.now()
  for (let page = 1; page <= pages; page++) {
    if (Date.now() - started > 20_000) throw new Error("PeopleForce pagination budget exceeded")
    const payload = page === 1 ? first : await fetchJson(`${url}&page=${page}`)
    validatePeopleForceSnapshot(payload, { page, pages, count })
    for (const item of (payload as { data: Array<{ id: string | number }> }).data) {
      const id = String(item.id)
      if (seen.has(id)) throw new Error("Duplicate PeopleForce leave across pages")
      seen.add(id)
      all.push(item)
    }
  }
  if (all.length !== count) throw new Error("Incomplete PeopleForce paginated snapshot")
  const complete = { data: all, metadata: { pagination: { page: 1, pages: 1, count: all.length, items: all.length } } }
  validatePeopleForceSnapshot(complete)
  return complete
}

/** Servidor-only: la key vive en env del server; nunca llega al client (REQ-8). */
async function fetchJsonDefault(url: string): Promise<unknown> {
  const apiKey = process.env.PEOPLEFORCE_API_KEY
  if (!apiKey) throw new Error("PEOPLEFORCE_API_KEY not set")
  const response = await fetch(url, {
    headers: { "X-API-KEY": apiKey, Accept: "application/json" },
    cache: "no-store",
    signal: AbortSignal.timeout(PF_FETCH_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`PeopleForce API responded ${response.status}`)
  return response.json()
}

type EmployeeMatch = { personId: string; memberId: string; celula: string | null }

/**
 * Matching chain (REQ-4): email → person (NOCASE) → global member
 * (1-row rule). Miss on email → canonical name. Total miss → undefined
 * (the caller logs unmatched and continues). The owner celula
 * (users.celula of the member row) rides along for the cell-specific
 * officiality check.
 */
async function matchEmployee(leave: NormalizedLeave): Promise<EmployeeMatch | undefined> {
  let person = leave.employeeEmail ? await getPersonByEmail(leave.employeeEmail) : undefined
  if (!person) {
    const canonical = normalizePersonName(leave.employeeName)
    if (canonical) person = await getPersonByCanonical(canonical)
  }
  if (!person) return undefined
  const member = await getMemberByPersonGlobal(person.id)
  if (!member) return undefined
  const owner = await getUserById(member.userId)
  return { personId: person.id, memberId: member.id, celula: owner?.celula ?? null }
}

/**
 * Refreshes the mirror when due (1x/day ART; `force` bypasses the meta —
 * worker/cron route). Fail-open: missing key or fetch error → {fetched:false}
 * without throwing. Returns how many leaves matched and how many went
 * unmatched.
 */
export async function refreshPeopleForceIfStale(
  deps: PeopleForceDeps = {},
  force = false,
): Promise<{ fetched: boolean; matched: number; unmatched: number }> {
  const today = todayISO()
  const lastSync = await getPeopleForceMeta(PF_SYNC_META_LAST_SYNC)
  if (!force && lastSync === today) return { fetched: false, matched: 0, unmatched: 0 }

  if (!process.env.PEOPLEFORCE_API_KEY) {
    console.warn("[peopleforce] skip (sin PEOPLEFORCE_API_KEY)")
    return { fetched: false, matched: 0, unmatched: 0 }
  }

  const from = daysFromNow(-PF_LOOKBACK_DAYS)
  const to = daysFromNow(PF_LOOKAHEAD_DAYS)
  const fetchJson = deps.fetchJson ?? fetchJsonDefault
  let payload: unknown
  try {
    payload = await fetchCompletePeopleForceSnapshot(fetchJson, `${PF_API_URL}?starts_on=${from}&ends_on=${to}`)
  } catch (error) {
    console.warn("[peopleforce] fetch falló:", error instanceof Error ? error.message : error)
    return { fetched: false, matched: 0, unmatched: 0 }
  }

  // Cheap pre-filter only (Lopez approval + window overlap): the leave is
  // NOT dropped here on cell grounds — matching runs first so every
  // candidate either upserts or lands in peopleforce_unmatched.
  const candidates = normalizeLeaveRequests(payload).filter(
    (leave) => isLopezApproved(leave.approvals) && leave.startsOn <= to && leave.endsOn >= from,
  )
  const upserts: PeopleForceLeaveInput[] = []
  let matched = 0
  let unmatched = 0
  const now = new Date().toISOString()
  for (const leave of candidates) {
    const match = await matchEmployee(leave)
    if (!match) {
      await upsertPeopleForceUnmatched({
        id: leave.id,
        employeeName: leave.employeeName,
        email: leave.employeeEmail,
        leaveType: leave.leaveType,
        startsOn: leave.startsOn,
        endsOn: leave.endsOn,
        createdAt: now,
      })
      unmatched += 1
      continue
    }
    // Cell-specific officiality (REQ-1): fixed Lopez + THIS celula's
    // supervisor. A matched leave with another celula's supervisor (or an
    // unknown celula) is skipped — window cleanup below removes its stale
    // row instead of keeping it.
    if (!isOfficialLeaveForCelula(leave.approvals, match.celula)) continue
    // The leave matched: drop any previous unmatched report row.
    await deletePeopleForceUnmatched(leave.id)
    upserts.push({
      id: leave.id,
      personId: match.personId,
      memberId: match.memberId,
      leaveType: leave.leaveType,
      startsOn: leave.startsOn,
      endsOn: leave.endsOn,
      halfDay: leave.halfDay,
      employeeEmail: leave.employeeEmail,
      employeeName: leave.employeeName,
      comment: leave.comment,
      approvals: leave.approvals,
      attachments: leave.attachments,
      createdAt: now,
      updatedAt: now,
    })
    matched += 1
  }

  await upsertPeopleForceLeaves(upserts)
  await deletePeopleForceLeavesOutsideWindow(from, to)
  // In-window rows that are NO LONGER official (e.g. a withdrawn leave or a
  // supervisor change): out.
  await deletePeopleForceLeavesExceptNotIn(
    upserts.map((row) => row.id),
    from,
    to,
  )
  await setPeopleForceMeta(PF_SYNC_META_LAST_SYNC, today)
  return { fetched: true, matched, unmatched }
}

/** Lazy 1x/día: garantiza espejo fresco antes de leer (llamadas de UI). */
export async function ensurePeopleForceCached(deps: PeopleForceDeps = {}): Promise<void> {
  await refreshPeopleForceIfStale(deps)
}

/**
 * Lee un array JSON defensivo (filas pre-059 traen '[]' por default; un
 * payload corrupto nunca rompe el merge — devuelve []).
 */
function parseJsonArray(raw: unknown): Array<Record<string, unknown>> {
  if (typeof raw !== "string") return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : []
  } catch {
    return []
  }
}

/**
 * Detalle PF de una fila del espejo (columnas 059) para el modal: array de
 * aprobaciones COMPLETO (Pamela incluida — se excluye al mostrar) y adjuntos
 * {filename, url} tal cual (las urls expiran, sin refresh).
 */
function rowToPfDetail(row: {
  employee_name: string | null
  comment: string | null
  approvals_json: string
  attachments_json: string
}): PfLeaveDetail {
  const approvals = parseJsonArray(row.approvals_json)
    .filter((a) => typeof a.id === "number")
    .map((a) => ({ id: a.id as number, name: String(a.fullName ?? ""), state: String(a.state ?? "") }))
  const attachments = parseJsonArray(row.attachments_json)
    .filter((a) => typeof a.filename === "string" && typeof a.url === "string")
    .map((a) => ({ filename: a.filename as string, url: a.url as string }))
  return {
    employeeName: row.employee_name ?? "",
    comment: row.comment ?? "",
    approvals,
    attachments,
  }
}

/**
 * Licencias oficiales como TimeOffEntry read-only (D7): id `pf-<id>`, type
 * `license`, status `approved`, note = PF leave_type, source 'peopleforce'.
 * Solo para los members dados (person-scoped); ventana default = la del sync.
 *
 * Fan-out multi-miembro: personId → TODAS las filas (`memberId[]`). Una
 * licencia de una persona presente en N filas emite N entradas (una por
 * fila) para que los solapes entre células se vean en cada fila. Con inputs
 * single-tenant la salida es idéntica a la histórica (el índice UNIQUE
 * parcial garantiza ≤1 fila por persona y tenant): id `pf-<id>` intacto. Solo
 * cuando una persona tiene >1 fila se sufija el id (`pf-<id>:<memberId>`)
 * para mantener ids únicos.
 */
export async function buildPeopleForceEntries(
  globalMembers: StoredMember[],
  from: string = daysFromNow(-PF_LOOKBACK_DAYS),
  to: string = daysFromNow(PF_LOOKAHEAD_DAYS),
): Promise<TimeOffEntry[]> {
  await ensurePeopleForceCached()
  const memberIdsByPerson = new Map<string, string[]>()
  for (const member of globalMembers) {
    if (!member.personId) continue
    const list = memberIdsByPerson.get(member.personId)
    if (list) list.push(member.id)
    else memberIdsByPerson.set(member.personId, [member.id])
  }
  if (memberIdsByPerson.size === 0) return []
  const [rows, cancelled] = await Promise.all([
    getPeopleForceLeavesByRange(from, to),
    listCancelledPfLeaveIds().then((ids) => new Set(ids)),
  ])
  return rows
    .filter((row) => row.official === 1 && memberIdsByPerson.has(row.person_id))
    .flatMap((row) => {
      const memberIds = memberIdsByPerson.get(row.person_id) ?? []
      const pfDetail = rowToPfDetail(row)
      const deactivated = cancelled.has(row.id)
      if (memberIds.length === 1) {
        return [
          {
            id: `pf-${row.id}`,
            memberId: memberIds[0],
            startDate: row.starts_on,
            endDate: row.ends_on,
            type: "license" as const,
            status: "approved" as const,
            note: row.leave_type,
            createdAt: row.created_at,
            source: "peopleforce" as const,
            pfDetail,
            deactivated,
          },
        ]
      }
      return memberIds.map((memberId) => ({
        id: `pf-${row.id}:${memberId}`,
        memberId,
        startDate: row.starts_on,
        endDate: row.ends_on,
        type: "license" as const,
        status: "approved" as const,
        note: row.leave_type,
        createdAt: row.created_at,
        source: "peopleforce" as const,
        pfDetail,
        deactivated,
      }))
    })
}

/**
 * Bloque de assignTasks (REQ-6): si alguna persona tiene licencia oficial que
 * cubre `date`, lanza listando nombres y la fecha. All-or-nothing: corre antes
 * de cualquier insert. Las ausencias cortas (`isShortLeaveType`: turno médico
 * o trámite rápido) NO bloquean — la persona trabaja ese día.
 */
export async function assertNoneOnOfficialLeave(personIds: string[], date: string): Promise<void> {
  const rows = (await listOfficialOnDate(personIds, date)).filter((row) => !isShortLeaveType(row.leaveType))
  if (rows.length === 0) return
  const names = rows.map((row) => row.name).join(", ")
  throw new Error(
    rows.length === 1
      ? `No se pueden asignar tareas: ${names} está de licencia el ${date}.`
      : `No se pueden asignar tareas: ${names} están de licencia el ${date}.`,
  )
}

/**
 * Badge /mis-tareas (REQ-7): leave_type de la licencia oficial de una persona
 * en una fecha, o null.
 */
export async function getOfficialLeaveTypeForPerson(personId: string, date: string): Promise<string | null> {
  const rows = await listOfficialOnDate([personId], date)
  return rows[0]?.leaveType ?? null
}

/** Una licencia dentro de la semana del widget del PM. */
export type LicensesWeekLeave = {
  personName: string
  celula: string | null
  leaveType: string
}

/** Un día (lunes..viernes) del widget de licencias del PM. */
export type LicensesWeekDay = {
  date: string
  weekdayLabel: string
  isToday: boolean
  leaves: LicensesWeekLeave[]
}

/** Etiquetas cortas Lu..Vi para las 5 columnas del mini calendario. */
const LICENSES_WEEK_LABELS = ["Lu", "Ma", "Mi", "Ju", "Vi"] as const

/**
 * Mini calendario "Licencias de la semana" del dashboard PM: lunes..viernes
 * ART de la semana que arranca en `weekStart` (lunes ISO), con las licencias
 * oficiales del espejo `peopleforce_leaves` (official=1) que solapan cada día,
 * de TODAS las células. Sin argumento (o con un valor no ISO) muestra la
 * semana ART actual. Nombre + célula se resuelven con el roster global
 * (listMembersGlobalWithPerson, dedupe por personId quedándose con la
 * primera — igual que el dashboard); sin match se usa el person_id como
 * nombre para no ocultar licencias oficiales. Ordenado por fecha y nombre.
 * `isToday` se calcula contra el hoy ART real: solo la semana actual lo trae
 * encendido (las demás semanas vienen con todo en false).
 */
export async function listLicensesWeek(weekStart?: string): Promise<LicensesWeekDay[]> {
  const today = todayISO()
  const currentMonday = addDays(today, -toArgWeekday(new Date(`${today}T12:00:00Z`)))
  const monday = weekStart && isISODate(weekStart) ? weekStart : currentMonday
  const friday = addDays(monday, 4)
  const [rows, roster, cancelled] = await Promise.all([
    getPeopleForceLeavesByRange(monday, friday),
    listMembersGlobalWithPerson(),
    // Las desactivadas no cuentan como licencias vigentes en el resumen.
    listCancelledPfLeaveIds().then((ids) => new Set(ids)),
  ])
  const personInfo = new Map<string, { personName: string; celula: string | null }>()
  for (const member of roster) {
    if (!member.personId || personInfo.has(member.personId)) continue
    personInfo.set(member.personId, {
      personName: member.displayName ?? member.name,
      celula: member.celula ?? null,
    })
  }
  const days: LicensesWeekDay[] = []
  for (let i = 0; i < 5; i++) {
    const date = addDays(monday, i)
    const leaves = rows
      .filter((row) => row.official === 1 && !cancelled.has(row.id) && row.starts_on <= date && row.ends_on >= date)
      .map((row) => {
        const info = personInfo.get(row.person_id)
        return {
          personName: info?.personName ?? row.person_id,
          celula: info?.celula ?? null,
          leaveType: row.leave_type,
        } satisfies LicensesWeekLeave
      })
      .sort((a, b) => a.personName.localeCompare(b.personName, "es"))
    days.push({ date, weekdayLabel: LICENSES_WEEK_LABELS[i], isToday: date === today, leaves })
  }
  return days
}

/**
 * Auth de la ruta cron (CRON_SECRET): compara el header `x-cron-secret` o
 * `Authorization: Bearer <secret>` contra el secret (patrón app/api/cron/*).
 * `secret` se inyecta para tests (default: env server-only). Sin secret →
 * siempre 401 (fail closed, REQ-8).
 */
export function isAuthorizedCronRequest(
  request: Request,
  secret: string | undefined = process.env.CRON_SECRET,
): boolean {
  if (!secret) return false
  const provided = request.headers.get("x-cron-secret") ?? request.headers.get("authorization")?.replace(/^Bearer\s+/i, "")
  return provided === secret
}
