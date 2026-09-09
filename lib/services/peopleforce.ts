/**
 * PeopleForce service — sync 1–2x/día de licencias oficiales (clon del patrón
 * holidays, D5) con espejo person-scoped y matching una sola vez al ingestar
 * (D4). Reglas invariantes:
 *
 * - REQ-1 (oficialidad): approvals state "approved" para AMBOS 333408
 *   (Lobello Sofía) Y 333401 (Lopez Sofía); 331174 NUNCA cuenta; cualquier
 *   leave_type. El state propio del leave NO se consulta a propósito: el
 *   estado global queda "pending" mientras Pamela no apruebe, y la regla
 *   LOCKED dice que Pamela no cuenta (decisión del usuario 2026-09-08).
 * - REQ-2 (refresh): day-marker ART en peopleforce_sync_meta; lazy ensure en
 *   lecturas (listAllTimeOff, assignTasks) cierra la carrera matinal.
 * - REQ-3 (ventana): upsert por PF id dentro de today−7d → today+60d; cleanup
 *   de filas que salen de la ventana. NUNCA escribe en time_off.
 * - REQ-4 (matching): employee.email → people.google_email (COLLATE NOCASE) →
 *   person → member (getMemberByPersonGlobal, regla de 1 fila); fallback
 *   normalizePersonName → getPersonByCanonical; miss → peopleforce_unmatched y
 *   el sync continúa.
 * - Contrato API del usuario: ÚNICA consulta GET leave_requests con header
 *   X-API-KEY (server-only), ventana starts_on/ends_on. Nada más.
 *
 * Fail-open: sin key o con error de fetch → warn + servir stale, nunca lanza
 * a la UI (D5).
 */
import type { StoredMember } from "@/lib/db/repos/members"
import { getMemberByPersonGlobal, listMembersGlobalWithPerson } from "@/lib/db/repos/members"
import { getPersonByCanonical, getPersonByEmail } from "@/lib/db/repos/people"
import {
  deletePeopleForceLeavesExceptNotIn,
  deletePeopleForceLeavesOutsideWindow,
  deletePeopleForceUnmatched,
  getPeopleForceLeavesByRange,
  getPeopleForceMeta,
  listOfficialOnDate,
  setPeopleForceMeta,
  upsertPeopleForceLeaves,
  upsertPeopleForceUnmatched,
  type PeopleForceLeaveInput,
} from "@/lib/db/repos/peopleforce"
import { normalizePersonName } from "@/lib/domain/person"
import { addDays, daysFromNow, isISODate, toArgWeekday, todayISO } from "@/lib/domain/date"
import type { PfLeaveDetail, TimeOffEntry } from "@/lib/domain/timeoff"

export const PF_OFFICIAL_APPROVER_IDS = [333408, 333401] as const
export const PF_NEVER_COUNTS_APPROVER_ID = 331174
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
 * Regla de oficialidad (REQ-1, contrato del usuario 2026-09-08): el leave es
 * oficial si y solo si sus approvals tienen "approved" para 333408 y 333401.
 * 331174 nunca se consulta y el state propio del leave tampoco: un leave con
 * ambos internos approved es oficial aunque su estado global siga "pending"
 * porque Pamela (externa) aún no aprobó. pending/rejected/missing de los
 * internos → no oficial.
 */
export function isOfficialLeave(approvals: Array<Pick<PfApproval, "id" | "state">>): boolean {
  const approved = (id: number): boolean => approvals.some((a) => a.id === id && a.state === "approved")
  return approved(333408) && approved(333401)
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

/** Servidor-only: la key vive en env del server; nunca llega al client (REQ-8). */
async function fetchJsonDefault(url: string): Promise<unknown> {
  const apiKey = process.env.PEOPLEFORCE_API_KEY
  if (!apiKey) throw new Error("PEOPLEFORCE_API_KEY not set")
  const response = await fetch(url, {
    headers: { "X-API-KEY": apiKey, Accept: "application/json" },
    cache: "no-store",
  })
  if (!response.ok) throw new Error(`PeopleForce API responded ${response.status}`)
  return response.json()
}

type EmployeeMatch = { personId: string; memberId: string }

/**
 * Cadena de matching (REQ-4): email → persona (NOCASE) → member global
 * (regla de 1 fila). Miss de email → canonical name. Miss total → undefined
 * (el caller escribe unmatched y sigue).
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
  return { personId: person.id, memberId: member.id }
}

/**
 * Refresca el espejo si hace falta (1x/día ART; `force` ignora el meta —
 * worker/ruta cron). Fail-open: sin key o error de fetch → {fetched:false}
 * sin propagar. Devuelve cuántas licencias se matchearon y cuántas quedaron
 * sin match.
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
    payload = await fetchJson(`${PF_API_URL}?starts_on=${from}&ends_on=${to}`)
  } catch (error) {
    console.warn("[peopleforce] fetch falló:", error instanceof Error ? error.message : error)
    return { fetched: false, matched: 0, unmatched: 0 }
  }

  const normalized = normalizeLeaveRequests(payload).filter(
    (leave) => leave.official && leave.startsOn <= to && leave.endsOn >= from,
  )
  const upserts: PeopleForceLeaveInput[] = []
  let matched = 0
  let unmatched = 0
  const now = new Date().toISOString()
  for (const leave of normalized) {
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
    // El leave matcheó: si antes estaba como unmatched, se limpia.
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
  // Filas in-window que ya NO son oficiales (ej. un leave retirado): fuera.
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
  const rows = await getPeopleForceLeavesByRange(from, to)
  return rows
    .filter((row) => row.official === 1 && memberIdsByPerson.has(row.person_id))
    .flatMap((row) => {
      const memberIds = memberIdsByPerson.get(row.person_id) ?? []
      const pfDetail = rowToPfDetail(row)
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
      }))
    })
}

/**
 * Bloque de assignTasks (REQ-6): si alguna persona tiene licencia oficial que
 * cubre `date`, lanza listando nombres y la fecha. All-or-nothing: corre antes
 * de cualquier insert.
 */
export async function assertNoneOnOfficialLeave(personIds: string[], date: string): Promise<void> {
  const rows = await listOfficialOnDate(personIds, date)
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
  const [rows, roster] = await Promise.all([
    getPeopleForceLeavesByRange(monday, friday),
    listMembersGlobalWithPerson(),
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
      .filter((row) => row.official === 1 && row.starts_on <= date && row.ends_on >= date)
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