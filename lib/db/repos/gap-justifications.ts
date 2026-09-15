/**
 * Gap justifications repository — motivo + link opcional que un supervisor
 * deja sobre una ventana de bache concreta (migrations 065/066).
 *
 * Patrón login-logs: rows snake_case, dominio camelCase, `mutate`/`query`/
 * `queryOne`, ids con `randomUUID`. Motivo/link INMUTABLES: no hay UPDATE —
 * anular marca status='voided' y re-justificar es una fila NUEVA.
 *
 * Anclaje dual: sheets por (task, member) con person_id NULL; Supabase por
 * (task, person) con member_id "" y person_id = people.id.
 */
import { randomUUID } from "node:crypto"

import { mutate, query, queryOne } from "../query"
import { clampJustificationMinutesToNet, netMinutesOfWindowHM } from "@/lib/domain/baches"
import type { GapJustificationRow, GapJustificationStatus } from "../schema"

export type GapJustification = {
  id: string
  taskId: string
  memberId: string
  /** people.id para Supabase; null para sheets (migración 066). */
  personId: string | null
  /** Jornada del bache (YYYY-MM-DD). */
  gapDate: string
  /** Ventana justificada ("HH:MM"). */
  windowFrom: string
  windowTo: string
  minutes: number
  motive: string
  link: string | null
  /** users.id del supervisor autor. */
  authorUserId: string
  status: GapJustificationStatus
  createdAt: string
  voidedAt: string | null
}

export type CreateJustificationInput = {
  taskId: string
  /** member_id de planilla; "" para Supabase (anclaje por persona). */
  memberId: string
  /** people.id para Supabase; omitir/null para sheets. */
  personId?: string | null
  gapDate: string
  windowFrom: string
  windowTo: string
  minutes: number
  motive: string
  /** Link opcional — solo http(s); vacío/null = sin link. */
  link?: string | null
  authorUserId: string
}

function toGapJustification(row: GapJustificationRow): GapJustification {
  return {
    id: row.id,
    taskId: row.task_id,
    memberId: row.member_id,
    personId: row.person_id ?? null,
    gapDate: row.gap_date,
    windowFrom: row.window_from,
    windowTo: row.window_to,
    minutes: Number(row.minutes),
    motive: row.motive,
    link: row.link,
    authorUserId: row.author_user_id,
    status: row.status,
    createdAt: row.created_at,
    voidedAt: row.voided_at,
  }
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const HH_MM = /^\d{2}:\d{2}$/

function assertLink(link: string | null | undefined): string | null {
  const trimmed = (link ?? "").trim()
  if (!trimmed) return null
  if (!/^https?:\/\/.+/i.test(trimmed)) {
    throw new Error("El link debe empezar con http:// o https://.")
  }
  return trimmed
}

/** true = taskId de iniciativa Supabase ("supabase:<schemaId>"). */
export function isSupabaseTaskId(taskId: string): boolean {
  return taskId.startsWith("supabase:")
}

/**
 * Clave de anclaje ventana ↔ justificación. Sheets: (task, member, fecha,
 * desde, hasta); Supabase: (task, person, fecha, desde, hasta) — cuando
 * personId viene no vacío, él manda sobre memberId.
 */
export function gapJustificationKey(
  taskId: string,
  memberId: string,
  gapDate: string,
  windowFrom: string,
  windowTo: string,
  personId?: string | null,
): string {
  const anchor = personId?.trim() ? personId.trim() : memberId
  return `${taskId}|${anchor}|${gapDate}|${windowFrom}|${windowTo}`
}

/** Clave de anclaje de una fila ya mapeada (elige persona o member). */
export function gapJustificationKeyOf(row: Pick<GapJustification, "taskId" | "memberId" | "personId" | "gapDate" | "windowFrom" | "windowTo">): string {
  return gapJustificationKey(row.taskId, row.memberId, row.gapDate, row.windowFrom, row.windowTo, row.personId)
}

/** Índice de activas por clave de anclaje — un solo pase, sin N+1. */
export function buildActiveJustificationIndex(rows: GapJustification[]): Map<string, GapJustification> {
  const index = new Map<string, GapJustification>()
  for (const row of rows) {
    if (row.status !== "active") continue
    index.set(gapJustificationKeyOf(row), row)
  }
  return index
}

export async function createJustification(input: CreateJustificationInput): Promise<GapJustification> {
  const motive = input.motive.trim()
  if (!motive) throw new Error("El motivo no puede estar vacío.")
  if (!input.taskId || !input.authorUserId) {
    throw new Error("Faltan datos de la justificación.")
  }
  if (!ISO_DATE.test(input.gapDate)) throw new Error("Fecha inválida.")
  if (!HH_MM.test(input.windowFrom) || !HH_MM.test(input.windowTo)) {
    throw new Error("Ventana inválida.")
  }
  if (!Number.isInteger(input.minutes) || input.minutes <= 0) {
    throw new Error("Minutos inválidos.")
  }
  // FIX wall-vs-net (2026-09-14): se registra el NETO de la ventana
  // (round(net/60), sin almuerzo/breaks), nunca el wall. Filas viejas con
  // wall (Juana 11:02→11:44 = 41' wall vs 29' net) se clampean en lectura
  // (dashboard); acá se clampean en escritura para no crear más deuda.
  const netMinutes = netMinutesOfWindowHM(input.windowFrom, input.windowTo)
  if (netMinutes <= 0) {
    throw new Error("La ventana neta es 0' (almuerzo/breaks excluidos) — no se puede justificar.")
  }
  // Clamp silencioso con hint en UI ("la ventana neta es 29', se registra
  // 29"): el cliente autofillea el neto, esto cubre APIs viejas/manuales.
  const minutes = clampJustificationMinutesToNet(input.minutes, input.windowFrom, input.windowTo)
  const link = assertLink(input.link)

  const supabase = isSupabaseTaskId(input.taskId)
  const personId = (input.personId ?? "").trim() || null
  const memberId = (input.memberId ?? "").trim()
  if (supabase) {
    if (!personId) throw new Error("Faltan datos de la justificación.")
  } else {
    if (!memberId) throw new Error("Faltan datos de la justificación.")
    if (personId) throw new Error("Faltan datos de la justificación.")
  }
  const storedMemberId = supabase ? "" : memberId
  const storedPersonId = supabase ? personId : null

  const id = randomUUID()
  const createdAt = new Date().toISOString()
  await mutate(
    `INSERT INTO gap_justifications
       (id, task_id, member_id, person_id, gap_date, window_from, window_to, minutes, motive, link, author_user_id, status, created_at, voided_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, NULL)`,
    [id, input.taskId, storedMemberId, storedPersonId, input.gapDate, input.windowFrom, input.windowTo, minutes, motive, link, input.authorUserId, createdAt],
  )
  const row = await queryOne<GapJustificationRow>("SELECT * FROM gap_justifications WHERE id = ?", [id])
  if (!row) throw new Error("La justificación no se pudo guardar.")
  return toGapJustification(row)
}

/**
 * Anula una justificación. Idempotente: si ya está anulada devuelve la fila
 * sin escribir. Solo el autor puede anular (error en español si no).
 */
export async function voidJustificationById(id: string, actorUserId: string): Promise<GapJustification> {
  const row = await queryOne<GapJustificationRow>("SELECT * FROM gap_justifications WHERE id = ?", [id])
  if (!row) throw new Error("La justificación no existe.")
  if (row.status !== "active") return toGapJustification(row)
  if (row.author_user_id !== actorUserId) {
    throw new Error("Solo el autor puede anular esta justificación.")
  }
  const voidedAt = new Date().toISOString()
  await mutate("UPDATE gap_justifications SET status = 'voided', voided_at = ? WHERE id = ? AND status = 'active'", [
    voidedAt,
    id,
  ])
  return { ...toGapJustification(row), status: "voided", voidedAt }
}

export async function getJustificationById(id: string): Promise<GapJustification | undefined> {
  const row = await queryOne<GapJustificationRow>("SELECT * FROM gap_justifications WHERE id = ?", [id])
  return row ? toGapJustification(row) : undefined
}

/**
 * Activas del rango — el join del dashboard carga UNA vez y matchea en
 * memoria. Trae AMBAS variantes: sheets (por member) y Supabase (por
 * persona); el match por clave lo resuelve cada consumidor.
 */
export async function getActiveForRange(desde: string, hasta: string): Promise<GapJustification[]> {
  const rows = await query<GapJustificationRow>(
    `SELECT * FROM gap_justifications
     WHERE gap_date >= ? AND gap_date <= ? AND status = 'active'
     ORDER BY gap_date DESC, window_from ASC`,
    [desde, hasta],
  )
  return rows.map(toGapJustification)
}

/** Activas de un (task, member) en el rango — lo que consume el diálogo de baches (sheets). */
export async function listActiveForTaskMember(
  taskId: string,
  memberId: string,
  desde: string,
  hasta: string,
): Promise<Array<GapJustification & { authorName: string | null }>> {
  const rows = await query<GapJustificationRow & { author_name: string | null }>(
    `SELECT j.*, u.username AS author_name
     FROM gap_justifications j
     LEFT JOIN users u ON u.id = j.author_user_id
     WHERE j.task_id = ? AND j.member_id = ?
       AND j.gap_date >= ? AND j.gap_date <= ? AND j.status = 'active'
     ORDER BY j.gap_date DESC, j.window_from ASC`,
    [taskId, memberId, desde, hasta],
  )
  return rows.map((row) => ({ ...toGapJustification(row), authorName: row.author_name }))
}

/** Activas de un (task, person) en el rango — lo que consume el diálogo de baches (Supabase). */
export async function listActiveForTaskPerson(
  taskId: string,
  personId: string,
  desde: string,
  hasta: string,
): Promise<Array<GapJustification & { authorName: string | null }>> {
  const rows = await query<GapJustificationRow & { author_name: string | null }>(
    `SELECT j.*, u.username AS author_name
     FROM gap_justifications j
     LEFT JOIN users u ON u.id = j.author_user_id
     WHERE j.task_id = ? AND j.person_id = ?
       AND j.gap_date >= ? AND j.gap_date <= ? AND j.status = 'active'
     ORDER BY j.gap_date DESC, j.window_from ASC`,
    [taskId, personId, desde, hasta],
  )
  return rows.map((row) => ({ ...toGapJustification(row), authorName: row.author_name }))
}

/**
 * Activas de UNA tarea Supabase en el rango, TODAS las personas (2026-09-15,
 * pintado azul de timelines): UNA query con autor para marcar gaps sin N+1.
 * El match por ventana/persona lo resuelve el caller (misma view-key
 * `fecha|desde|hasta` HH:MM que el diálogo).
 */
export async function listActiveForSupabaseTask(
  taskId: string,
  desde: string,
  hasta: string,
): Promise<Array<GapJustification & { authorName: string | null }>> {
  const rows = await query<GapJustificationRow & { author_name: string | null }>(
    `SELECT j.*, u.username AS author_name
     FROM gap_justifications j
     LEFT JOIN users u ON u.id = j.author_user_id
     WHERE j.task_id = ?
       AND j.gap_date >= ? AND j.gap_date <= ? AND j.status = 'active'
     ORDER BY j.gap_date DESC, j.window_from ASC`,
    [taskId, desde, hasta],
  )
  return rows.map((row) => ({ ...toGapJustification(row), authorName: row.author_name }))
}

/** Anuladas de un (task, member) en el rango — lo que consume el diálogo de baches (sheets). */
export async function listVoidedForTaskMember(
  taskId: string,
  memberId: string,
  desde: string,
  hasta: string,
): Promise<Array<GapJustification & { authorName: string | null }>> {
  const rows = await query<GapJustificationRow & { author_name: string | null }>(
    `SELECT j.*, u.username AS author_name
     FROM gap_justifications j
     LEFT JOIN users u ON u.id = j.author_user_id
     WHERE j.task_id = ? AND j.member_id = ?
       AND j.gap_date >= ? AND j.gap_date <= ? AND j.status = 'voided'
     ORDER BY j.gap_date DESC, j.window_from ASC, j.created_at ASC`,
    [taskId, memberId, desde, hasta],
  )
  return rows.map((row) => ({ ...toGapJustification(row), authorName: row.author_name }))
}

/** Anuladas de un (task, person) en el rango — lo que consume el diálogo de baches (Supabase). */
export async function listVoidedForTaskPerson(
  taskId: string,
  personId: string,
  desde: string,
  hasta: string,
): Promise<Array<GapJustification & { authorName: string | null }>> {
  const rows = await query<GapJustificationRow & { author_name: string | null }>(
    `SELECT j.*, u.username AS author_name
     FROM gap_justifications j
     LEFT JOIN users u ON u.id = j.author_user_id
     WHERE j.task_id = ? AND j.person_id = ?
       AND j.gap_date >= ? AND j.gap_date <= ? AND j.status = 'voided'
     ORDER BY j.gap_date DESC, j.window_from ASC, j.created_at ASC`,
    [taskId, personId, desde, hasta],
  )
  return rows.map((row) => ({ ...toGapJustification(row), authorName: row.author_name }))
}

// ---------------------------------------------------------------------------
// Historial agrupado supervisor → usuario (vista PM, incluye anuladas)
// ---------------------------------------------------------------------------

export type JustificationHistoryEntry = GapJustification & {
  taskTitle: string
  /** Nombre del member (display global si hay persona vinculada; Supabase: display de people). */
  memberName: string
  /** Célula dueña del member (users.celula del owner; Supabase: primera célula del roster con ese person_id). */
  celula: string | null
  authorName: string | null
}

export type JustificationUserGroup = {
  memberId: string
  /** people.id para filas Supabase; null para sheets. */
  personId?: string | null
  memberName: string
  celula: string | null
  justifications: JustificationHistoryEntry[]
}

export type JustificationSupervisorGroup = {
  supervisorId: string
  supervisorName: string
  users: JustificationUserGroup[]
}

/**
 * Historial del rango en UNA query (joins a tasks, initiatives, members,
 * people y users — sin N+1), agrupado autor-supervisor → miembro/persona.
 * Incluye las anuladas (marcadas con status='voided'), ordenadas por fecha
 * desc. Sheets agrupa por member; Supabase por person (personName/personId).
 */
export async function listHistoryGrouped(desde: string, hasta: string): Promise<JustificationSupervisorGroup[]> {
  const rows = await query<
    GapJustificationRow & {
      task_title: string | null
      initiative_name: string | null
      member_name: string | null
      person_name: string | null
      direct_person_name: string | null
      member_celula: string | null
      person_celula: string | null
      author_name: string | null
    }
  >(
    `SELECT j.*,
            t.title AS task_title,
            ii.name AS initiative_name,
            m.name AS member_name,
            p.display_name AS person_name,
            pp.display_name AS direct_person_name,
            um.celula AS member_celula,
            (SELECT u2.celula FROM members mm
              JOIN users u2 ON u2.id = mm.user_id
              WHERE mm.person_id = j.person_id AND u2.celula IS NOT NULL
              LIMIT 1) AS person_celula,
            ua.username AS author_name
     FROM gap_justifications j
     LEFT JOIN tasks t ON t.id = j.task_id
     LEFT JOIN initiatives ii ON ii.schema_id = CASE WHEN j.task_id LIKE 'supabase:%' THEN SUBSTR(j.task_id, 10) ELSE NULL END
     LEFT JOIN members m ON m.id = j.member_id
     LEFT JOIN people p ON p.id = m.person_id
     LEFT JOIN people pp ON pp.id = j.person_id
     LEFT JOIN users um ON um.id = m.user_id
     LEFT JOIN users ua ON ua.id = j.author_user_id
     WHERE j.gap_date >= ? AND j.gap_date <= ?
     ORDER BY ua.username COLLATE NOCASE, member_name COLLATE NOCASE, j.gap_date DESC, j.window_from ASC`,
    [desde, hasta],
  )

  const bySupervisor = new Map<string, JustificationSupervisorGroup>()
  for (const row of rows) {
    const base = toGapJustification(row)
    const isPersonRow = Boolean(base.personId)
    const entry: JustificationHistoryEntry = {
      ...base,
      taskTitle: row.task_title ?? row.initiative_name ?? (isPersonRow ? base.taskId.slice("supabase:".length) : "Tarea eliminada"),
      memberName: isPersonRow
        ? (row.direct_person_name ?? "Miembro")
        : (row.person_name ?? row.member_name ?? "Miembro eliminado"),
      celula: isPersonRow ? (row.person_celula ?? null) : (row.member_celula ?? null),
      authorName: row.author_name,
    }
    let sup = bySupervisor.get(base.authorUserId)
    if (!sup) {
      sup = { supervisorId: base.authorUserId, supervisorName: row.author_name ?? "Supervisor", users: [] }
      bySupervisor.set(base.authorUserId, sup)
    }
    const groupKey = isPersonRow ? `person:${base.personId}` : `member:${base.memberId}`
    let userGroup = sup.users.find((u) =>
      isPersonRow ? u.personId === base.personId : u.memberId === base.memberId && !u.personId,
    )
    if (!userGroup) {
      userGroup = {
        memberId: isPersonRow ? "" : base.memberId,
        personId: isPersonRow ? base.personId : null,
        memberName: entry.memberName,
        celula: entry.celula,
        justifications: [],
      }
      // Clave estable para React: la guarda el consumidor vía memberId/personId.
      void groupKey
      sup.users.push(userGroup)
    }
    userGroup.justifications.push(entry)
  }
  return [...bySupervisor.values()]
}
