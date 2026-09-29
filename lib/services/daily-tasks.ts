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
  moveBankTask,
  updateBankTask,
  type BankTask,
  type MoveDirection,
  type UpdateBankTaskInput,
} from "@/lib/db/repos/task-bank-switch"
import { assignMany, listByDate, listForPersonOnDate, movePersonAssignment, unassign, type AssignmentWithDetails } from "@/lib/db/repos/task-assignments-switch"
import { recordOpen, summaryForDate } from "@/lib/db/repos/task-open-events-switch"
import { queryOne } from "@/lib/db/query-switch"
import type { TaskAssignmentRow } from "@/lib/db/schema"
import { listMembersByPersonIds, listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch"
import { listSanctionsCovering } from "@/lib/db/repos/timeoff-switch"
import { resolveGroupPersonIds } from "@/lib/services/task-groups"
import { notifyAssignedTasks } from "@/lib/services/slack-notifications"
import { listOfficialOnDate } from "@/lib/db/repos/peopleforce-switch"
import { assertNoneOnOfficialLeave, ensurePeopleForceCached } from "@/lib/services/peopleforce"
import { assertNoneSanctioned } from "@/lib/services/timeoff"
import { todayISO, toArgDate } from "@/lib/domain/date"
import { isShortLeaveType } from "@/lib/domain/timeoff"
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

/**
 * Reorder one bank task up/down for the acting supervisor. The move is scoped
 * to the caller's visible bank (VISIBLE_WHERE in the repo), so a PM or another
 * supervisor can never reposition a task they cannot see. Returns the new
 * visible order so the UI can refresh deterministically.
 */
export async function reorderTaskBankForUser(userId: string, taskId: string, direction: MoveDirection): Promise<BankTask[]> {
  await moveBankTask(userId, taskId, direction)
  return listVisibleBankTasks(userId)
}

// ---------------------------------------------------------------------------
// Assignments
// ---------------------------------------------------------------------------

export type AssignTasksInput = {
  taskIds: string[]
  personIds: string[]
  assignDate: string
  /**
   * Assign via a saved group (design D10): when present, the group's ACTIVE
   * personIds are resolved server-side at assign time and INTERSECTED with
   * `personIds`. Empty `personIds` = whole group (back-compat with
   * "Asignar a todos"). The assignment flow below stays untouched — the group
   * is just an alternative person source (snapshot, no group_id stored).
   */
  groupId?: string
}

export async function assignTasks(
  userId: string,
  input: AssignTasksInput,
  options: { now?: Date } = {},
): Promise<{ assigned: number; skipped: number }> {
  if (!isISODate(input.assignDate)) throw new Error("La fecha de asignación no es válida.")
  const requestedIds = [...new Set(input.personIds.filter(Boolean))]
  const resolvedIds = input.groupId ? await resolveGroupPersonIds(input.groupId) : requestedIds
  const uniquePersonIds = input.groupId && requestedIds.length > 0
    ? resolvedIds.filter((id) => requestedIds.includes(id))
    : resolvedIds
  if (uniquePersonIds.length === 0) throw new Error("Elegí al menos una persona.")
  const uniqueTaskIds = [...new Set(input.taskIds.filter(Boolean))]
  if (uniqueTaskIds.length === 0) throw new Error("Elegí al menos una tarea.")

  // Licencias de PeopleForce (REQ-6, D6): lazy ensure cierra la carrera matinal
  // (una aprobación overnight se sincroniza antes del bloque — REQ-2) y el
  // bloque all-or-nothing corre ANTES de cualquier insert: si alguna persona
  // tiene licencia oficial que cubre assignDate, la llamada completa falla con
  // nombres + fecha. Fail-open sin key. Filas pre-existentes nunca se tocan.
  await ensurePeopleForceCached()
  await assertNoneOnOfficialLeave(uniquePersonIds, input.assignDate)
  // Manual sanctions: same all-or-nothing contract — a sanctioned person on
  // assignDate fails the whole call with names + date, before any insert.
  await assertNoneSanctioned(uniquePersonIds, input.assignDate)

  // Validar TODAS las tareas primero: si una no es visible, no se asigna
  // ninguna (evita asignaciones parciales por una tarea inválida).
  const tasks: BankTask[] = []
  for (const taskId of uniqueTaskIds) {
    const task = await getVisibleBankTask(userId, taskId)
    if (!task) throw new Error("La tarea no existe o no tenés permiso para asignarla.")
    tasks.push(task)
  }

  let assigned = 0
  let skipped = 0
  // NEW assignments per person across all tasks — the Slack notification
  // fires once per person AFTER every insert succeeded (fail-open side
  // effect: a Slack error can never fail the assignment).
  const assignedByPerson: Record<string, number> = {}
  for (const task of tasks) {
    // Snapshot frozen at assign time (spec 3.x / design D9).
    const result = await assignMany(
      uniquePersonIds.map((personId) => ({
        taskId: task.id,
        personId,
        assignDate: input.assignDate,
        assignedBy: userId,
        linkSnapshot: task.link,
      })),
    )
    assigned += result.assigned
    skipped += result.skipped
    for (const [personId, count] of Object.entries(result.byPerson)) {
      assignedByPerson[personId] = (assignedByPerson[personId] ?? 0) + count
    }
  }
  await notifyAssignedTasks(assignedByPerson, { now: options.now })
  return { assigned, skipped }
}

/** Today's assignments for one person — the /mis-tareas view (today only, ART). */
export async function todaysForPerson(personId: string): Promise<AssignmentWithDetails[]> {
  return listForPersonOnDate(personId, todayISO())
}

/**
 * Quita una asignación por su id. Scope: la asignación debe pertenecer al
 * supervisor que la pide (assigned_by) — o el PM (solo lectura NO puede;
 * el PM no pasa por acá porque su vista no tiene controles).
 */
export async function unassignTaskForUser(userId: string, assignmentId: string): Promise<boolean> {
  const row = await queryOne<{ id: string; assigned_by: string }>(
    "SELECT id, assigned_by FROM task_assignments WHERE id = ?",
    [assignmentId],
  )
  if (!row) return false
  if (row.assigned_by !== userId) {
    throw new Error("Esta asignación no fue creada por vos.")
  }
  return unassign(assignmentId)
}

/**
 * Reorder one assignment up/down within its person+date order. Scope: the
 * assignment must belong to the acting supervisor (assigned_by), same
 * criterion as `unassignTaskForUser`. Returns the new ordered list so the
 * UI can refresh deterministically.
 */
export async function reorderPersonAssignmentForUser(
  userId: string,
  assignmentId: string,
  direction: "up" | "down",
): Promise<AssignmentWithDetails[]> {
  const row = await queryOne<{ id: string; person_id: string; assign_date: string; assigned_by: string }>(
    "SELECT id, person_id, assign_date, assigned_by FROM task_assignments WHERE id = ?",
    [assignmentId],
  )
  if (!row) throw new Error("La asignación no existe.")
  if (row.assigned_by !== userId) {
    throw new Error("Esta asignación no fue creada por vos.")
  }
  return movePersonAssignment(row.person_id, row.assign_date, assignmentId, direction)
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
  /** Earliest open (ART); null = never opened. */
  firstOpenedAt: string | null
  opens: number
  /** user.id of whoever assigned this task. */
  assignedBy: string
  /** Username of the assigner; null when the user no longer exists. */
  assignedByName: string | null
}

export type DaySummary = {
  assignDate: string
  assignments: AssignmentSummary[]
  total: number
  opened: number
  /** "N sin abrir de M" — the aggregate the supervisor reads first. */
  unopened: number
  /**
   * Persona → PF leave_type de su licencia oficial que cubre assignDate
   * (REQ-7). Solo personas con asignaciones en la fecha; badge "Licencia".
   */
  leaveByPerson: Record<string, string>
  /**
   * Persona sancionada con sanción vigente que cubre assignDate
   * (sanciones-guardias). Solo personas con asignaciones en la fecha;
   * badge "Sanción". Se quedan LISTADAS (nunca se filtran), counts intactos.
   */
  sanctionedByPerson: Record<string, true>
}

/** Full plain-language summary for one date (bank + events joined). */
export async function buildSummary(assignDate: string): Promise<DaySummary> {
  // Lectura de daily-tasks: lazy ensure del espejo PF (REQ-2, fail-open sin key).
  await ensurePeopleForceCached()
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
    firstOpenedAt: trackingByAssignment.get(a.id)?.firstOpenedAt ?? null,
    opens: trackingByAssignment.get(a.id)?.opens ?? 0,
    assignedBy: a.assignedBy,
    assignedByName: a.assignedByUsername,
  }))

  const personIds = [...new Set(assignments.map((a) => a.personId))]
  const leaves = personIds.length > 0 ? await listOfficialOnDate(personIds, assignDate) : []
  const leaveByPerson: Record<string, string> = {}
  // Las ausencias cortas (turno médico o trámite rápido) no son licencia
  // para daily-tasks: no entran al mapa y la persona figura disponible.
  for (const leave of leaves) {
    if (isShortLeaveType(leave.leaveType)) continue
    leaveByPerson[leave.personId] = leave.leaveType
  }

  // Sanción vigente en assignDate: se queda LISTADA (nunca se filtra) y se
  // marca para el badge — batched single JOIN read, sin N+1. El JOIN de
  // listSanctionsCovering devuelve memberId, así que se mapea a personId con
  // el roster batched (memberToPerson, mismo patrón que pm-dashboard).
  const sanctionedByPerson: Record<string, true> = {}
  if (personIds.length > 0) {
    const sanctions = await listSanctionsCovering(personIds, assignDate)
    if (sanctions.length > 0) {
      const sanctionMembers = await listMembersByPersonIds(personIds)
      const memberToPerson = new Map<string, string>()
      for (const member of sanctionMembers) {
        if (member.personId) memberToPerson.set(member.id, member.personId)
      }
      for (const sanction of sanctions) {
        const sanctionedPersonId = memberToPerson.get(sanction.memberId)
        if (sanctionedPersonId) sanctionedByPerson[sanctionedPersonId] = true
      }
    }
  }

  return {
    assignDate,
    assignments: rows,
    total: rows.length,
    opened: rows.filter((r) => r.opens > 0).length,
    unopened: rows.filter((r) => r.opens === 0).length,
    leaveByPerson,
    sanctionedByPerson,
  }
}

// ---------------------------------------------------------------------------
// Unmatched logins (design D8 — supervisor alert surface)
// ---------------------------------------------------------------------------

export { listUnmatched as listUnmatchedLogins } from "@/lib/db/repos/login-logs-switch"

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
