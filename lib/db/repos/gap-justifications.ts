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
import {
  EXCESS_PERIODS_SEC,
  netMinutesOfWindowHM,
  type ExcessPeriod,
} from "@/lib/domain/baches"
import type { GapJustificationRow, GapJustificationStatus } from "../schema"

/**
 * Tipo de anclaje (migración 083): `window` = bache por ventana (default,
 * incluye las filas previas); `excess` = justificación de exceso por período.
 */
export type GapJustificationAnchorKind = "window" | "excess"

export type GapJustification = {
  id: string
  taskId: string
  memberId: string
  /** people.id para Supabase; null para sheets (migración 066). */
  personId: string | null
  /** Jornada del bache/exceso (YYYY-MM-DD). */
  gapDate: string
  /** Ventana justificada ("HH:MM"). En exceso: bordes del período (083). */
  windowFrom: string
  windowTo: string
  minutes: number
  motive: string
  link: string | null
  /** users.id del supervisor autor. */
  authorUserId: string
  status: GapJustificationStatus
  /** 'window' = bache; 'excess' = exceso por período (migración 083). */
  anchorKind: GapJustificationAnchorKind
  /** Jornada del exceso (YYYY-MM-DD); null en justificaciones de bache. */
  excessDate: string | null
  /** Período del exceso; null en justificaciones de bache. */
  excessPeriod: ExcessPeriod | null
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
  /** Ventana ("HH:MM") — requerida para `anchorKind='window'`. En exceso se ignora (ancla por fecha + período). */
  windowFrom?: string
  windowTo?: string
  minutes: number
  /**
   * Neto DISCOUNTABLE de la ventana en minutos canónicos, resuelto por el caller
   * (`resolveBacheWindowNetMinutes`, auditoría 2026-09-30). Ausente/null =
   * `netMinutesOfWindowHM(from, to)`, el neto del SPAN — que para una ventana
   * INTRA es MÁS ANCHO que el remanente `net − M` que la ventana realmente
   * justifica. Cuando viene, es la única fuente del clamp de escritura y
   * coincide con los `minutes` que los lectores exponen en la ventana.
   */
  windowNetMinutes?: number | null
  motive: string
  /** Link opcional — solo http(s); vacío/null = sin link. */
  link?: string | null
  authorUserId: string
  /** Tipo de anclaje (083). Default `'window'` (bache). */
  anchorKind?: GapJustificationAnchorKind
  /** Período del exceso ('morning'|'afternoon') — requerido si `anchorKind='excess'`. */
  excessPeriod?: ExcessPeriod | null
}

/** Normaliza el período leído de la 083 (string libre) al dominio. */
function toExcessPeriod(value: string | null | undefined): ExcessPeriod | null {
  return value === "morning" || value === "afternoon" ? value : null
}

/** Segundos del día → "HH:MM" (para los bordes del período en filas de exceso). */
function hmOfSecondsOfDay(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds))
  const hours = String(Math.floor(safe / 3600)).padStart(2, "0")
  const minutes = String(Math.floor((safe % 3600) / 60)).padStart(2, "0")
  return `${hours}:${minutes}`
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
    anchorKind: row.anchor_kind === "excess" ? "excess" : "window",
    excessDate: row.excess_date ?? null,
    excessPeriod: toExcessPeriod(row.excess_period),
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

/**
 * Clave de anclaje de una justificación de EXCESO (083): (task, member|person,
 * fecha, período). El literal `excess` separa la clave de las de ventana
 * (`windowFrom` siempre es "HH:MM", nunca `excess`): no hay colisión posible.
 * Cuando `personId` viene no vacío, él manda sobre `memberId` (Supabase).
 */
export function gapExcessJustificationKey(
  taskId: string,
  memberId: string,
  excessDate: string,
  excessPeriod: ExcessPeriod,
  personId?: string | null,
): string {
  const anchor = personId?.trim() ? personId.trim() : memberId
  return `${taskId}|${anchor}|excess|${excessDate}|${excessPeriod}`
}

/**
 * Índice de activas por clave de anclaje — un solo pase, sin N+1. Solo
 * ventanas: las filas de exceso (`anchorKind='excess'`) anclan por fecha +
 * período y no comparten el espacio de claves de las ventanas.
 */
export function buildActiveJustificationIndex(rows: GapJustification[]): Map<string, GapJustification> {
  const index = new Map<string, GapJustification>()
  for (const row of rows) {
    if (row.status !== "active") continue
    if (row.anchorKind === "excess") continue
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
  if (!Number.isInteger(input.minutes) || input.minutes <= 0) {
    throw new Error("Minutos inválidos.")
  }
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

  const anchorKind: GapJustificationAnchorKind = input.anchorKind === "excess" ? "excess" : "window"
  let windowFrom: string
  let windowTo: string
  let minutes: number
  let excessDate: string | null = null
  let excessPeriod: ExcessPeriod | null = null
  if (anchorKind === "excess") {
    const period = toExcessPeriod(input.excessPeriod)
    if (!period) throw new Error("Período inválido.")
    const bounds = EXCESS_PERIODS_SEC.find((item) => item.period === period)
    if (!bounds) throw new Error("Período inválido.")
    // El ancla del exceso son las columnas propias (083, D2): la fecha viaja
    // en `gap_date`/`excess_date` y el período en `excess_period`. Las columnas
    // de ventana guardan los bordes del período solo para respetar el NOT NULL
    // histórico; el anclaje NUNCA es por ventana sintética.
    excessDate = input.gapDate
    excessPeriod = period
    windowFrom = hmOfSecondsOfDay(bounds.startSec)
    windowTo = hmOfSecondsOfDay(bounds.endSec)
    // El clamp O2 (min(pedido, bucket)) vive en el core, que conoce el bucket.
    minutes = Math.round(input.minutes)
    if (minutes <= 0) throw new Error("Minutos inválidos.")
  } else {
    if (!input.windowFrom || !input.windowTo) throw new Error("Ventana inválida.")
    if (!HH_MM.test(input.windowFrom) || !HH_MM.test(input.windowTo)) {
      throw new Error("Ventana inválida.")
    }
    // FIX wall-vs-net (2026-09-14, lunch-only desde la regla flexible
    // 2026-09-16): se registra el NETO de la ventana (round(net/60), sin
    // almuerzo), nunca el wall. Filas viejas con wall se clampean en lectura
    // (dashboard); acá se clampean en escritura para no crear más deuda.
    //
    // Auditoría 2026-09-30: el caller puede pasar `windowNetMinutes` con el neto
    // REAL de la ventana (el remanente `net − M` de un intra, no el span). Cuando
    // viene, manda sobre el neto del span: es lo único que garantiza que el
    // registro no diga más minutos de los que la ventana justifica.
    const spanNetMinutes = netMinutesOfWindowHM(input.windowFrom, input.windowTo)
    const resolved = input.windowNetMinutes
    const netMinutes =
      typeof resolved === "number" && Number.isFinite(resolved)
        ? Math.max(0, Math.floor(resolved))
        : spanNetMinutes
    if (netMinutes <= 0) {
      throw new Error("La ventana neta es 0' (almuerzo excluido) — no se puede justificar.")
    }
    // Clamp silencioso con hint en UI ("la ventana neta es 29', se registra
    // 29"): el cliente autofillea el neto, esto cubre APIs viejas/manuales.
    minutes = Math.max(0, Math.min(Math.round(input.minutes), netMinutes))
    if (minutes <= 0) {
      throw new Error("Minutos inválidos.")
    }
    windowFrom = input.windowFrom
    windowTo = input.windowTo
  }

  const id = randomUUID()
  const createdAt = new Date().toISOString()
  await mutate(
    `INSERT INTO gap_justifications
       (id, task_id, member_id, person_id, gap_date, window_from, window_to, minutes, motive, link, author_user_id, status, anchor_kind, excess_date, excess_period, created_at, voided_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, NULL)`,
    [
      id,
      input.taskId,
      storedMemberId,
      storedPersonId,
      input.gapDate,
      windowFrom,
      windowTo,
      minutes,
      motive,
      link,
      input.authorUserId,
      anchorKind,
      excessDate,
      excessPeriod,
      createdAt,
    ],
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
 * Activas de VENTANA del rango — el join del dashboard carga UNA vez y
 * matchea en memoria. Trae AMBAS variantes: sheets (por member) y Supabase
 * (por persona); el match por clave lo resuelve cada consumidor. Las
 * justificaciones de exceso (`anchor_kind='excess'`) NO entran: se leen por
 * `getActiveExcessForRange` (espacio de anclaje propio, 083).
 */
export async function getActiveForRange(desde: string, hasta: string): Promise<GapJustification[]> {
  const rows = await query<GapJustificationRow>(
    `SELECT * FROM gap_justifications
     WHERE gap_date >= ? AND gap_date <= ? AND status = 'active' AND anchor_kind = 'window'
     ORDER BY gap_date DESC, window_from ASC`,
    [desde, hasta],
  )
  return rows.map(toGapJustification)
}

/**
 * Activas de EXCESO del rango (083) — TODAS las tareas y personas, UNA query.
 * El overview las indexa en memoria por (persona, tarea, fecha, período) para
 * descontar el exceso justificado del neto (R7.4/R6.2).
 */
export async function getActiveExcessForRange(desde: string, hasta: string): Promise<GapJustification[]> {
  const rows = await query<GapJustificationRow>(
    `SELECT * FROM gap_justifications
     WHERE anchor_kind = 'excess' AND excess_date >= ? AND excess_date <= ? AND status = 'active'
     ORDER BY excess_date DESC, excess_period ASC`,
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
     WHERE j.task_id = ? AND j.member_id = ? AND j.anchor_kind = 'window'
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
     WHERE j.task_id = ? AND j.person_id = ? AND j.anchor_kind = 'window'
       AND j.gap_date >= ? AND j.gap_date <= ? AND j.status = 'active'
     ORDER BY j.gap_date DESC, j.window_from ASC`,
    [taskId, personId, desde, hasta],
  )
  return rows.map((row) => ({ ...toGapJustification(row), authorName: row.author_name }))
}

/**
 * Minutos ACTIVOS de justificación por ancla (task × member/person) y DÍA —
 * insumo del histórico de justificados de /analytics (S4/S9). El día del ancla
 * es `excess_date` cuando es un exceso y `gap_date` en las ventanas
 * (`COALESCE`); con `range` el filtro va en SQL, sin él devuelve todo el
 * histórico. Agrupa las activas de las `taskIds` dadas (una sola query; lista
 * vacía ⇒ sin query). El caller resuelve el ancla a usuario: planilla usa
 * `member_id` (person_id NULL), plataforma usa `person_id` (member_id "").
 */
export type ActiveJustificationSumRow = {
  task_id: string
  member_id: string
  person_id: string | null
  /** Jornada del ancla (YYYY-MM-DD). */
  day: string
  /** 'window' = ventana de bache; 'excess' = exceso por período (083). */
  anchor_kind: "window" | "excess"
  /** Período del exceso (solo anchor 'excess'); null en ventanas. */
  excess_period: ExcessPeriod | null
  minutes: number
}

export async function sumActiveJustificationMinutes(
  taskIds: readonly string[],
  range?: { desde: string; hasta: string },
): Promise<ActiveJustificationSumRow[]> {
  if (taskIds.length === 0) return []
  const rangeClause = range
    ? " AND COALESCE(excess_date, gap_date) >= ? AND COALESCE(excess_date, gap_date) <= ?"
    : ""
  const args = range ? [...taskIds, range.desde, range.hasta] : [...taskIds]
  const rows = await query<ActiveJustificationSumRow>(
    `SELECT task_id, member_id, person_id, COALESCE(excess_date, gap_date) AS day,
            anchor_kind, excess_period,
            COALESCE(SUM(minutes), 0) AS minutes
     FROM gap_justifications
     WHERE status = 'active' AND task_id IN (${taskIds.map(() => "?").join(", ")})${rangeClause}
     GROUP BY task_id, member_id, person_id, day, anchor_kind, excess_period`,
    args,
  )
  return rows.map((row) => ({
    task_id: row.task_id,
    member_id: row.member_id,
    person_id: row.person_id ?? null,
    day: String(row.day),
    anchor_kind: row.anchor_kind === "excess" ? "excess" : "window",
    excess_period:
      row.excess_period === "morning" || row.excess_period === "afternoon" ? row.excess_period : null,
    minutes: Number(row.minutes ?? 0),
  }))
}

/**
 * Minutos ACTIVOS por (task_id, día) para UN ancla (person_id de plataforma,
 * member_id de planilla — se suman AMBAS cuando el usuario tiene las dos) en
 * el rango. Insumo de la vista por usuario de /analytics: el caller mapea
 * `task_id` a su iniciativa (`supabase:<schema>` o taskId crudo de planilla).
 */
export type AnchorJustificationDayRow = {
  task_id: string
  /** Jornada del ancla (YYYY-MM-DD). */
  day: string
  /** 'window' = ventana de bache; 'excess' = exceso por período (083). */
  anchor_kind: "window" | "excess"
  /** Período del exceso (solo anchor 'excess'); null en ventanas. */
  excess_period: ExcessPeriod | null
  minutes: number
}

export async function sumActiveJustificationMinutesByAnchor(input: {
  desde: string
  hasta: string
  personId?: string | null
  memberId?: string | null
}): Promise<AnchorJustificationDayRow[]> {
  const personId = input.personId?.trim()
  const memberId = input.memberId?.trim()
  if (!personId && !memberId) return []
  const anchorClauses: string[] = []
  const args: string[] = []
  if (personId) {
    anchorClauses.push("person_id = ?")
    args.push(personId)
  }
  if (memberId) {
    anchorClauses.push("member_id = ?")
    args.push(memberId)
  }
  const rows = await query<AnchorJustificationDayRow>(
    `SELECT task_id, COALESCE(excess_date, gap_date) AS day,
            anchor_kind, excess_period,
            COALESCE(SUM(minutes), 0) AS minutes
     FROM gap_justifications
     WHERE status = 'active' AND (${anchorClauses.join(" OR ")})
       AND COALESCE(excess_date, gap_date) >= ? AND COALESCE(excess_date, gap_date) <= ?
     GROUP BY task_id, day, anchor_kind, excess_period`,
    [...args, input.desde, input.hasta],
  )
  return rows.map((row) => ({
    task_id: row.task_id,
    day: String(row.day),
    anchor_kind: row.anchor_kind === "excess" ? "excess" : "window",
    excess_period:
      row.excess_period === "morning" || row.excess_period === "afternoon" ? row.excess_period : null,
    minutes: Number(row.minutes ?? 0),
  }))
}

/**
 * Activas de TODAS las tareas en el rango, con sus anclas — insumo del
 * contrato de tiempos exclusivos (`/api/analytics/daily`): el caller mapea
 * `task_id` → iniciativa (`supabase:<schema>` | taskId) y `person_id`/
 * `member_id` → usuario canónico. Mismos filtros y agrupación que
 * `sumActiveJustificationMinutes`, sin la lista de taskIds.
 */
export async function sumActiveJustificationMinutesInRange(
  desde: string,
  hasta: string,
): Promise<ActiveJustificationSumRow[]> {
  const rows = await query<ActiveJustificationSumRow>(
    `SELECT task_id, member_id, person_id, COALESCE(excess_date, gap_date) AS day,
            anchor_kind, excess_period,
            COALESCE(SUM(minutes), 0) AS minutes
     FROM gap_justifications
     WHERE status = 'active'
       AND COALESCE(excess_date, gap_date) >= ? AND COALESCE(excess_date, gap_date) <= ?
     GROUP BY task_id, member_id, person_id, day, anchor_kind, excess_period`,
    [desde, hasta],
  )
  return rows.map((row) => ({
    task_id: row.task_id,
    member_id: row.member_id,
    person_id: row.person_id ?? null,
    day: String(row.day),
    anchor_kind: row.anchor_kind === "excess" ? "excess" : "window",
    excess_period:
      row.excess_period === "morning" || row.excess_period === "afternoon" ? row.excess_period : null,
    minutes: Number(row.minutes ?? 0),
  }))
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
  /** Optional exact movement dates: avoid reading annotations on empty days. */
  dates?: readonly string[],
): Promise<Array<GapJustification & { authorName: string | null }>> {
  const exactDates = dates === undefined ? undefined : [...new Set(dates)].filter((date) => date >= desde && date <= hasta).sort()
  if (exactDates?.length === 0) return []
  const datePredicate = exactDates
    ? `j.gap_date IN (${exactDates.map(() => "?").join(",")})`
    : "j.gap_date >= ? AND j.gap_date <= ?"
  const rows = await query<GapJustificationRow & { author_name: string | null }>(
    `SELECT j.*, u.username AS author_name
     FROM gap_justifications j
     LEFT JOIN users u ON u.id = j.author_user_id
     WHERE j.task_id = ? AND j.anchor_kind = 'window'
       AND ${datePredicate} AND j.status = 'active'
     ORDER BY j.gap_date DESC, j.window_from ASC`,
    [taskId, ...(exactDates ?? [desde, hasta])],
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
     WHERE j.task_id = ? AND j.member_id = ? AND j.anchor_kind = 'window'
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
     WHERE j.task_id = ? AND j.person_id = ? AND j.anchor_kind = 'window'
       AND j.gap_date >= ? AND j.gap_date <= ? AND j.status = 'voided'
     ORDER BY j.gap_date DESC, j.window_from ASC, j.created_at ASC`,
    [taskId, personId, desde, hasta],
  )
  return rows.map((row) => ({ ...toGapJustification(row), authorName: row.author_name }))
}

/**
 * Activas de EXCESO de un (task, member) en el rango (083) — lo que consume
 * el diálogo de baches (sheets). Anclan por `excess_date` + `excess_period`.
 */
export async function listActiveExcessForTaskMember(
  taskId: string,
  memberId: string,
  desde: string,
  hasta: string,
): Promise<Array<GapJustification & { authorName: string | null }>> {
  const rows = await query<GapJustificationRow & { author_name: string | null }>(
    `SELECT j.*, u.username AS author_name
     FROM gap_justifications j
     LEFT JOIN users u ON u.id = j.author_user_id
     WHERE j.task_id = ? AND j.member_id = ? AND j.anchor_kind = 'excess'
       AND j.excess_date >= ? AND j.excess_date <= ? AND j.status = 'active'
     ORDER BY j.excess_date DESC, j.excess_period ASC, j.created_at ASC`,
    [taskId, memberId, desde, hasta],
  )
  return rows.map((row) => ({ ...toGapJustification(row), authorName: row.author_name }))
}

/**
 * Activas de EXCESO de un (task, person) en el rango (083) — lo que consume
 * el diálogo de baches (Supabase).
 */
export async function listActiveExcessForTaskPerson(
  taskId: string,
  personId: string,
  desde: string,
  hasta: string,
): Promise<Array<GapJustification & { authorName: string | null }>> {
  const rows = await query<GapJustificationRow & { author_name: string | null }>(
    `SELECT j.*, u.username AS author_name
     FROM gap_justifications j
     LEFT JOIN users u ON u.id = j.author_user_id
     WHERE j.task_id = ? AND j.person_id = ? AND j.anchor_kind = 'excess'
       AND j.excess_date >= ? AND j.excess_date <= ? AND j.status = 'active'
     ORDER BY j.excess_date DESC, j.excess_period ASC, j.created_at ASC`,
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
