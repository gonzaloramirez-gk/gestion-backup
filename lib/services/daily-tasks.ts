/**
 * Daily tasks service — use cases over the bank/assignment/event repos.
 *
 * Invariants live here (design D10): scope rules on top of the repo SQL,
 * link snapshots copied at assign time, plain-language summaries, and
 * best-effort broken-link detection (malformed URL = pure check; non-200 =
 * per-URL cached fetch that never blocks rendering).
 */
import { cache } from "react"

import {
  createBankTask,
  deleteBankTask,
  getVisibleBankTask,
  listVisibleBankTasks,
  updateBankTask,
  type BankTask,
  type UpdateBankTaskInput,
} from "@/lib/db/repos/task-bank"
import { assignMany, listByDate, listForPersonOnDate, type AssignmentWithDetails } from "@/lib/db/repos/task-assignments"
import { recordOpen, summaryForDate } from "@/lib/db/repos/task-open-events"
import { queryOne } from "@/lib/db/query"
import type { TaskAssignmentRow } from "@/lib/db/schema"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members"
import { todayISO, toArgDate } from "@/lib/domain/date"
import { isISODate } from "@/lib/domain/date"

const memoBank = cache((userId: string) => listVisibleBankTasks(userId))

// ---------------------------------------------------------------------------
// Bank operations (scoped)
// ---------------------------------------------------------------------------

export async function listBankTasks(userId: string): Promise<BankTask[]> {
  return memoBank(userId)
}

export async function getBankTask(userId: string, id: string): Promise<BankTask | undefined> {
  return getVisibleBankTask(userId, id)
}

export type CreateBankTaskInput = {
  title: string
  link: string
  description?: string
  scope: "shared" | "private"
}

export async function createBankTaskForUser(userId: string, input: CreateBankTaskInput): Promise<BankTask> {
  const title = input.title.trim()
  if (!title) throw new Error("El título es obligatorio.")
  if (!input.link.trim()) throw new Error("El link es obligatorio.")
  if (input.scope !== "shared" && input.scope !== "private") {
    throw new Error("El alcance debe ser shared o private.")
  }
  return createBankTask(userId, { ...input, title, link: input.link.trim() })
}

export async function updateBankTaskForUser(
  userId: string,
  id: string,
  patch: UpdateBankTaskInput,
): Promise<BankTask | undefined> {
  if (patch.title !== undefined && !patch.title.trim()) {
    throw new Error("El título no puede quedar vacío.")
  }
  if (patch.link !== undefined && !patch.link.trim()) {
    throw new Error("El link no puede quedar vacío.")
  }
  return updateBankTask(userId, id, patch)
}

/** Scoped delete — false when the task belongs to another supervisor. */
export async function deleteBankTaskForUser(userId: string, id: string): Promise<boolean> {
  return deleteBankTask(userId, id)
}

// ---------------------------------------------------------------------------
// Broken-link detection (spec 2.2 — warning, never blocking)
// ---------------------------------------------------------------------------

export type LinkHealth = "ok" | "malformed" | "unreachable" | "unknown"

const linkHealthCache = new Map<string, { status: LinkHealth; at: number }>()
const LINK_CACHE_TTL_MS = 60 * 60 * 1000

/**
 * Best-effort link health: "malformed" when the URL cannot be parsed,
 * "unreachable" when the GET does not answer 2xx (per-URL cache, 3s
 * timeout), "unknown" when the check is skipped (non-http(s) or lookup
 * failure). `fetchFn` is injectable for offline tests.
 */
export async function checkLinkHealth(
  link: string,
  fetchFn: typeof fetch = fetch,
): Promise<LinkHealth> {
  const cached = linkHealthCache.get(link)
  if (cached && Date.now() - cached.at < LINK_CACHE_TTL_MS) return cached.status

  let url: URL
  try {
    url = new URL(link)
  } catch {
    linkHealthCache.set(link, { status: "malformed", at: Date.now() })
    return "malformed"
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    linkHealthCache.set(link, { status: "unknown", at: Date.now() })
    return "unknown"
  }

  try {
    const response = await fetchFn(url, {
      method: "HEAD",
      redirect: "follow",
      signal: AbortSignal.timeout(3000),
    })
    const status: LinkHealth = response.ok ? "ok" : "unreachable"
    linkHealthCache.set(link, { status, at: Date.now() })
    return status
  } catch {
    linkHealthCache.set(link, { status: "unreachable", at: Date.now() })
    return "unreachable"
  }
}

// ---------------------------------------------------------------------------
// Assignments
// ---------------------------------------------------------------------------

export type AssignTasksInput = {
  taskId: string
  personIds: string[]
  assignDate: string
}

export async function assignTasks(userId: string, input: AssignTasksInput): Promise<{ assigned: number; skipped: number }> {
  const task = await getVisibleBankTask(userId, input.taskId)
  if (!task) throw new Error("La tarea no existe o no tenés permiso para asignarla.")
  if (!isISODate(input.assignDate)) throw new Error("La fecha de asignación no es válida.")
  const uniquePersonIds = [...new Set(input.personIds.filter(Boolean))]
  if (uniquePersonIds.length === 0) throw new Error("Elegí al menos una persona.")
  // Snapshot frozen at assign time (spec 3.x / design D9).
  return assignMany(
    uniquePersonIds.map((personId) => ({
      taskId: task.id,
      personId,
      assignDate: input.assignDate,
      assignedBy: userId,
      linkSnapshot: task.link,
    })),
  )
}

/** Today's assignments for one person — the /mis-tareas view (today only, ART). */
export async function todaysForPerson(personId: string): Promise<AssignmentWithDetails[]> {
  return listForPersonOnDate(personId, todayISO())
}

// ---------------------------------------------------------------------------
// Passive open event (design D6 — card click POST → 303 to the link)
// ---------------------------------------------------------------------------

export type OpenOutcome =
  /** Event recorded; browser must 303 to this (the frozen link snapshot). */
  | { status: "opened"; redirectTo: string }
  /** No valid person session (expired) — route 303s to /mis-tareas/login. */
  | { status: "no-session" }
  /** Assignment missing, not theirs, or not for today — 303 back to /mis-tareas. */
  | { status: "no-assignment" }

/**
 * Record one open event for a card click, but ONLY when the assignment
 * belongs to the person AND is assigned for today (ART date) — stale cards
 * and cross-person IDs are ignored. Every click appends an event (spec 4.1:
 * two clicks = two events; first-open = earliest).
 */
export async function recordPersonOpen(
  personId: string | null,
  assignmentId: string,
  meta: { ip: string | null; userAgent: string | null; now?: Date },
): Promise<OpenOutcome> {
  if (!personId || !assignmentId) return { status: "no-assignment" }
  const now = meta.now ?? new Date()
  const today = toArgDate(now.toISOString())

  const row = await queryOne<TaskAssignmentRow>(
    "SELECT * FROM task_assignments WHERE id = ?",
    [assignmentId],
  )
  if (!row || row.person_id !== personId || row.assign_date !== today) {
    return { status: "no-assignment" }
  }

  await recordOpen({
    assignmentId,
    openedAt: now.toISOString(),
    ip: meta.ip,
    userAgent: meta.userAgent,
  })
  return { status: "opened", redirectTo: row.link_snapshot }
}

// ---------------------------------------------------------------------------
// Supervisor summary (spec 4.2 — plain language, derived, no status buttons)
// ---------------------------------------------------------------------------

export type AssignmentSummary = {
  assignmentId: string
  personId: string
  personName: string
  taskId: string
  taskTitle: string
  taskDescription: string | null
  linkSnapshot: string
  taskLink: string
  /** ⚠ current bank link differs from the snapshot the person opens. */
  linkChanged: boolean
  linkHealth: LinkHealth
  /** Earliest open (ART); null = never opened. */
  firstOpenedAt: string | null
  opens: number
}

export type DaySummary = {
  assignDate: string
  assignments: AssignmentSummary[]
  total: number
  opened: number
  /** "N sin abrir de M" — the aggregate the supervisor reads first. */
  unopened: number
}

/** Full plain-language summary for one date (bank + events joined). */
export async function buildSummary(assignDate: string): Promise<DaySummary> {
  const [assignments, tracking] = await Promise.all([listByDate(assignDate), summaryForDate(assignDate)])
  const trackingByAssignment = new Map(tracking.map((t) => [t.assignmentId, t]))

  const rows: AssignmentSummary[] = assignments.map((a) => ({
    assignmentId: a.id,
    personId: a.personId,
    personName: a.personDisplayName || a.personName,
    taskId: a.taskId,
    taskTitle: a.taskTitle,
    taskDescription: a.taskDescription,
    linkSnapshot: a.linkSnapshot,
    taskLink: a.taskLink,
    linkChanged: a.linkSnapshot !== a.taskLink,
    linkHealth: "unknown",
    firstOpenedAt: trackingByAssignment.get(a.id)?.firstOpenedAt ?? null,
    opens: trackingByAssignment.get(a.id)?.opens ?? 0,
  }))

  // Link health is best-effort and independent per row — resolved lazily
  // and in parallel, cached per URL afterwards. "unknown" stays when the
  // lookup fails; the UI never blocks on it.
  await Promise.all(
    rows.map(async (row) => {
      row.linkHealth = await checkLinkHealth(row.linkSnapshot)
    }),
  )

  return {
    assignDate,
    assignments: rows,
    total: rows.length,
    opened: rows.filter((r) => r.opens > 0).length,
    unopened: rows.filter((r) => r.opens === 0).length,
  }
}

// ---------------------------------------------------------------------------
// Unmatched logins (design D8 — supervisor alert surface)
// ---------------------------------------------------------------------------

export { listUnmatched as listUnmatchedLogins } from "@/lib/db/repos/login-logs"

// ---------------------------------------------------------------------------
// Celula index (PM filter over a day summary)
// ---------------------------------------------------------------------------

/** Person → celulas she belongs to (via member links), for filtering. */
export async function celulaByPersonIndex(): Promise<Record<string, string[]>> {
  const members = await listMembersGlobalWithPerson()
  const map: Record<string, string[]> = {}
  for (const member of members) {
    if (!member.personId || !member.celula) continue
    ;(map[member.personId] ??= []).push(member.celula)
  }
  return map
}
