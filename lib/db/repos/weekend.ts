/**
 * Guaridas de finde repository (migration 058) — polls de disponibilidad de
 * Slack, reacciones categorizadas, asignaciones reales del finde, quotas por
 * fecha y el mapa célula → canal de Slack.
 *
 * Convenciones (mismas del resto de los repos): filas snake_case del schema,
 * dominio camelCase devuelto, ids randomUUID, upserts por unique key. El
 * scan de Slack (lib/services/slack-weekend-poll.ts) es el único escritor de
 * polls/reacciones; asignaciones y quotas se editan desde la app.
 */
import { randomUUID } from "node:crypto"

import { addDays, isISODate } from "../../domain/date"
import { mutate, query, queryOne } from "../query"
import type {
  WeekendAssignmentRow,
  WeekendChannelRow,
  WeekendDraftRow,
  WeekendManualCandidateRow,
  WeekendPollReactionRow,
  WeekendPollRow,
  WeekendQuotaRow,
  WeekendDayChoice,
} from "../schema"

// ---------------------------------------------------------------------------
// Dominio
// ---------------------------------------------------------------------------

export type WeekendPoll = {
  id: string
  channelId: string
  messageTs: string
  saturdayDate: string | null
  sundayDate: string | null
  rawText: string
  scannedAt: string
}

export type WeekendPollReaction = {
  id: string
  pollId: string
  slackUserId: string
  personId: string | null
  dayChoice: WeekendDayChoice
  conflict: number
  createdAt: string
}

export type WeekendAssignment = {
  id: string
  date: string
  personId: string
  createdBy: string | null
  createdAt: string
  /** Supervisor de guardia ese día (migración 060) — la exportación excluye supervisores salvo este flag. */
  isOnDuty: boolean
}

export type WeekendPollWithReactions = {
  poll: WeekendPoll
  reactions: WeekendPollReaction[]
}

/** Entrada del scan al guardar/categorizar una reacción. */
export type WeekendReactionInput = {
  slackUserId: string
  personId: string | null
  dayChoice: WeekendDayChoice
  conflict: number
}

function toPoll(row: WeekendPollRow): WeekendPoll {
  return {
    id: row.id,
    channelId: row.channel_id,
    messageTs: row.message_ts,
    saturdayDate: row.saturday_date,
    sundayDate: row.sunday_date,
    rawText: row.raw_text,
    scannedAt: row.scanned_at,
  }
}

function toReaction(row: WeekendPollReactionRow): WeekendPollReaction {
  return {
    id: row.id,
    pollId: row.poll_id,
    slackUserId: row.slack_user_id,
    personId: row.person_id,
    dayChoice: row.day_choice,
    conflict: row.conflict,
    createdAt: row.created_at,
  }
}

function toAssignment(row: WeekendAssignmentRow): WeekendAssignment {
  return {
    id: row.id,
    date: row.date,
    personId: row.person_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
    // Filas pre-migración 060 (tests viejos sin migrar) → 0 = no de guardia.
    isOnDuty: Number((row as Partial<WeekendAssignmentRow>).is_on_duty ?? 0) === 1,
  }
}

// ---------------------------------------------------------------------------
// Polls + reacciones
// ---------------------------------------------------------------------------

/**
 * Crea o actualiza el poll por (channel_id, message_ts) y devuelve su id.
 * Re-scan: refresca fechas/texto/scanned_at sin duplicar la fila.
 */
export async function upsertWeekendPoll(input: {
  channelId: string
  messageTs: string
  saturdayDate: string | null
  sundayDate: string | null
  rawText: string
}): Promise<string> {
  const now = new Date().toISOString()
  const existing = await queryOne<Pick<WeekendPollRow, "id">>(
    "SELECT id FROM weekend_polls WHERE channel_id = ? AND message_ts = ?",
    [input.channelId, input.messageTs],
  )
  if (existing) {
    await mutate(
      "UPDATE weekend_polls SET saturday_date = ?, sunday_date = ?, raw_text = ?, scanned_at = ? WHERE id = ?",
      [input.saturdayDate, input.sundayDate, input.rawText, now, existing.id],
    )
    return existing.id
  }
  const id = randomUUID()
  await mutate(
    "INSERT INTO weekend_polls (id, channel_id, message_ts, saturday_date, sunday_date, raw_text, scanned_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [id, input.channelId, input.messageTs, input.saturdayDate, input.sundayDate, input.rawText, now],
  )
  return id
}

export async function getWeekendPoll(
  channelId: string,
  messageTs: string,
): Promise<WeekendPoll | undefined> {
  const row = await queryOne<WeekendPollRow>(
    "SELECT * FROM weekend_polls WHERE channel_id = ? AND message_ts = ?",
    [channelId, messageTs],
  )
  return row ? toPoll(row) : undefined
}

/** Polls recientes (más nuevos primero) — alimentará la vista /guaridas. */
export async function listWeekendPolls(limit = 20): Promise<WeekendPoll[]> {
  const rows = await query<WeekendPollRow>(
    "SELECT * FROM weekend_polls ORDER BY scanned_at DESC, message_ts DESC LIMIT ?",
    [limit],
  )
  return rows.map(toPoll)
}

/** Polls con sus reacciones agrupadas (2 queries, sin N+1). */
export async function listWeekendPollsWithReactions(
  limit = 20,
): Promise<WeekendPollWithReactions[]> {
  const polls = await listWeekendPolls(limit)
  if (polls.length === 0) return []
  const ids = polls.map((p) => p.id)
  const rows = await query<WeekendPollReactionRow>(
    `SELECT * FROM weekend_poll_reactions WHERE poll_id IN (${ids.map(() => "?").join(", ")})
     ORDER BY slack_user_id ASC`,
    ids,
  )
  const byPoll = new Map<string, WeekendPollReaction[]>()
  for (const row of rows) {
    const reaction = toReaction(row)
    const list = byPoll.get(reaction.pollId) ?? []
    list.push(reaction)
    byPoll.set(reaction.pollId, list)
  }
  return polls.map((poll) => ({ poll, reactions: byPoll.get(poll.id) ?? [] }))
}

/** Fechas editables después del scan (el parse es best-effort). */
export async function setWeekendPollDates(
  pollId: string,
  saturdayDate: string | null,
  sundayDate: string | null,
): Promise<void> {
  await mutate("UPDATE weekend_polls SET saturday_date = ?, sunday_date = ? WHERE id = ?", [
    saturdayDate,
    sundayDate,
    pollId,
  ])
}

/**
 * Reemplaza TODAS las reacciones del poll (delete + insert): un re-scan
 * nunca deja filas viejas ni duplica usuarios (UNIQUE(poll, slack_user)).
 * El círculo rojo puro (day_choice none) nunca se persiste: se filtra acá
 * como defensa y el delete previo limpia los none existentes del poll.
 * Devuelve la cantidad insertada.
 */
export async function replaceWeekendPollReactions(
  pollId: string,
  reactions: WeekendReactionInput[],
): Promise<number> {
  await mutate("DELETE FROM weekend_poll_reactions WHERE poll_id = ?", [pollId])
  const now = new Date().toISOString()
  // Defensa: solo rojo puro se excluye; rojo + día ya viene resuelto como
  // día con conflict = 1 y sí se guarda.
  const persistable = reactions.filter((reaction) => reaction.dayChoice !== "none")
  for (const reaction of persistable) {
    await mutate(
      "INSERT INTO weekend_poll_reactions (id, poll_id, slack_user_id, person_id, day_choice, conflict, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [
        randomUUID(),
        pollId,
        reaction.slackUserId,
        reaction.personId,
        reaction.dayChoice,
        reaction.conflict,
        now,
      ],
    )
  }
  return persistable.length
}

/**
 * Watermark del scan semanal: ¿hay algún poll guardado con scanned_at >= iso?
 * El worker lo consulta (viernes 00:00 ART) para no re-escanear tras un
 * reinicio del proceso — el propio scan además es idempotente por (channel,
 * message_ts).
 */
export async function hasWeekendScanSince(iso: string): Promise<boolean> {
  const row = await queryOne<Pick<WeekendPollRow, "id">>(
    "SELECT id FROM weekend_polls WHERE scanned_at >= ? LIMIT 1",
    [iso],
  )
  return row !== undefined
}

// ---------------------------------------------------------------------------
// Asignaciones reales del finde
// ---------------------------------------------------------------------------

/** Marca quién trabajó una fecha; re-marcar el mismo (date, person) no duplica. */
export async function upsertWeekendAssignment(
  date: string,
  personId: string,
  createdBy: string | null,
  isOnDuty = false,
): Promise<void> {
  const now = new Date().toISOString()
  await mutate(
    `INSERT INTO weekend_assignments (id, date, person_id, created_by, created_at, is_on_duty)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (date, person_id) DO NOTHING`,
    [randomUUID(), date, personId, createdBy, now, isOnDuty ? 1 : 0],
  )
}

/**
 * Marca/desmarca "de guardia" una asignación existente (migración 060).
 * No crea la fila: el toggle sobre una celda aún sin guardar vive en el
 * estado del tablero y lo persiste el save (delete + insert con el flag).
 * Devuelve true cuando la fila existía y se actualizó.
 */
export async function setWeekendOnDuty(
  date: string,
  personId: string,
  onDuty: boolean,
): Promise<boolean> {
  const changes = await mutate("UPDATE weekend_assignments SET is_on_duty = ? WHERE date = ? AND person_id = ?", [
    onDuty ? 1 : 0,
    date,
    personId,
  ])
  return changes > 0
}

export async function deleteWeekendAssignment(date: string, personId: string): Promise<void> {
  await mutate("DELETE FROM weekend_assignments WHERE date = ? AND person_id = ?", [date, personId])
}

/** Borra TODAS las asignaciones de una fecha — usado por el save de /guaridas (replace-all). */
export async function deleteWeekendAssignmentsForDate(date: string): Promise<void> {
  await mutate("DELETE FROM weekend_assignments WHERE date = ?", [date])
}

/** Asignaciones dentro de un rango ISO inclusivo (ordenadas por fecha). */
export async function getWeekendAssignmentsInRange(
  startDate: string,
  endDate: string,
): Promise<WeekendAssignment[]> {
  const rows = await query<WeekendAssignmentRow>(
    "SELECT * FROM weekend_assignments WHERE date >= ? AND date <= ? ORDER BY date ASC, person_id ASC",
    [startDate, endDate],
  )
  return rows.map(toAssignment)
}

/**
 * Personas que trabajaron el finde ANTERIOR a referenceDate (sábado + domingo
 * previos, ISO). Es la fuente de verdad de los colores de sugerencia de
 * /guaridas. Rango vacío o fecha inválida → Set vacío (nunca lanza).
 */
export async function getWorkedLastWeekend(referenceDate: string): Promise<Set<string>> {
  if (!isISODate(referenceDate)) return new Set()
  const [year, month, day] = referenceDate.split("-").map(Number)
  // getDay() local: 0 = domingo … 6 = sábado. Días hasta el sábado más
  // reciente ESTRICTAMENTE anterior (domingo → 1, lunes → 2, … sábado → 7).
  const weekday = new Date(year, month - 1, day).getDay()
  const daysSinceSaturday = ((weekday + 1) % 7) || 7
  const saturday = addDays(referenceDate, -daysSinceSaturday)
  const sunday = addDays(saturday, 1)
  const assignments = await getWeekendAssignmentsInRange(saturday, sunday)
  return new Set(assignments.map((a) => a.personId))
}

/**
 * Historial de guardias de una persona: fechas ISO (YYYY-MM-DD) donde quedó
 * asignada, más recientes primero. Para el menú ⋮ → Ver historial.
 * personId vacío o límite inválido → lista vacía (nunca lanza por input).
 */
export async function getGuardHistory(personId: string, limit = 10): Promise<string[]> {
  const trimmed = personId.trim()
  if (!trimmed) return []
  const safeLimit = Math.max(1, Math.min(30, Number.isFinite(limit) ? Math.round(limit) : 10))
  const rows = await query<Pick<WeekendAssignmentRow, "date">>(
    "SELECT date FROM weekend_assignments WHERE person_id = ? ORDER BY date DESC LIMIT ?",
    [trimmed, safeLimit],
  )
  return rows.map((row) => row.date)
}

// ---------------------------------------------------------------------------
// Quotas por fecha
// ---------------------------------------------------------------------------

export async function upsertWeekendQuota(date: string, slots: number): Promise<void> {
  await mutate(
    `INSERT INTO weekend_quotas (date, slots) VALUES (?, ?)
     ON CONFLICT (date) DO UPDATE SET slots = excluded.slots`,
    [date, slots],
  )
}

/** Cupo definido para la fecha; undefined = sin fila (default de la UI). */
export async function getWeekendQuota(date: string): Promise<number | undefined> {
  const row = await queryOne<WeekendQuotaRow>("SELECT * FROM weekend_quotas WHERE date = ?", [date])
  return row ? row.slots : undefined
}

export async function deleteWeekendQuota(date: string): Promise<void> {
  await mutate("DELETE FROM weekend_quotas WHERE date = ?", [date])
}

// ---------------------------------------------------------------------------
// Canales por célula
// ---------------------------------------------------------------------------

export async function upsertWeekendChannel(celula: string, channelId: string): Promise<void> {
  await mutate(
    `INSERT INTO weekend_channels (celula, channel_id, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (celula) DO UPDATE SET channel_id = excluded.channel_id, updated_at = excluded.updated_at`,
    [celula, channelId, new Date().toISOString()],
  )
}

export async function listWeekendChannels(): Promise<Array<{ celula: string; channelId: string }>> {
  const rows = await query<WeekendChannelRow>("SELECT * FROM weekend_channels ORDER BY celula ASC")
  return rows.map((row) => ({ celula: row.celula, channelId: row.channel_id }))
}

export async function deleteWeekendChannel(celula: string): Promise<void> {
  await mutate("DELETE FROM weekend_channels WHERE celula = ?", [celula])
}

// ---------------------------------------------------------------------------
// Candidatos manuales (059) — guaridas sin Slack
// ---------------------------------------------------------------------------

export async function addManualCandidate(
  celula: string,
  personId: string,
  choice: WeekendDayChoice,
  createdBy: string | null,
): Promise<void> {
  await mutate(
    `INSERT INTO weekend_manual_candidates (id, celula, person_id, day_choice, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (celula, person_id) DO UPDATE SET day_choice = excluded.day_choice, created_by = excluded.created_by, created_at = excluded.created_at`,
    [randomUUID(), celula, personId, choice, createdBy, new Date().toISOString()],
  )
}

export async function deleteManualCandidate(celula: string, personId: string): Promise<void> {
  await mutate("DELETE FROM weekend_manual_candidates WHERE celula = ? AND person_id = ?", [celula, personId])
}

export async function listManualCandidates(
  celula?: string,
): Promise<Array<{ id: string; celula: string; personId: string; choice: WeekendDayChoice }>> {
  const rows = await query<WeekendManualCandidateRow>(
    celula
      ? "SELECT * FROM weekend_manual_candidates WHERE celula = ? ORDER BY created_at ASC"
      : "SELECT * FROM weekend_manual_candidates ORDER BY created_at ASC",
    celula ? [celula] : [],
  )
  return rows.map((row) => ({
    id: row.id,
    celula: row.celula,
    personId: row.person_id,
    choice: row.day_choice,
  }))
}

// ---------------------------------------------------------------------------
// Borrador persistido (061) — sobrevive a la recarga, se limpia al Guardar
// ---------------------------------------------------------------------------

export type WeekendDraft = {
  weekendKey: string
  saturdayDate: string
  sundayDate: string
  payload: string
  updatedBy: string | null
  updatedByName: string | null
  updatedAt: string
  version: number
}

function toDraft(row: WeekendDraftRow): WeekendDraft {
  return {
    weekendKey: row.weekend_key,
    saturdayDate: row.saturday_date,
    sundayDate: row.sunday_date,
    payload: row.payload,
    updatedBy: row.updated_by,
    updatedByName: row.updated_by_name,
    updatedAt: row.updated_at,
    version: Number(row.version ?? 0),
  }
}

/** Borrador más nuevo del finde (undefined = sin borrador o sin tabla aún). */
export async function getWeekendDraft(weekendKey: string): Promise<WeekendDraft | undefined> {
  try {
    const row = await queryOne<WeekendDraftRow>("SELECT * FROM weekend_drafts WHERE weekend_key = ?", [
      weekendKey,
    ])
    return row ? toDraft(row) : undefined
  } catch {
    // Tabla aún sin migrar (dev sin restart): sin borrador, sin romper.
    return undefined
  }
}

/** Guarda el borrador (upsert por finde). No toca asignaciones reales. */
export async function upsertWeekendDraft(input: {
  weekendKey: string
  saturdayDate: string
  sundayDate: string
  payload: string
  updatedBy: string | null
  updatedByName: string | null
}): Promise<void> {
  const now = new Date().toISOString()
  await mutate(
    `INSERT INTO weekend_drafts (weekend_key, saturday_date, sunday_date, payload, updated_by, updated_by_name, updated_at, version)
     VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT version FROM weekend_drafts WHERE weekend_key = ?), 0) + 1)
     ON CONFLICT (weekend_key) DO UPDATE SET
       saturday_date = excluded.saturday_date,
       sunday_date = excluded.sunday_date,
       payload = excluded.payload,
       updated_by = excluded.updated_by,
       updated_by_name = excluded.updated_by_name,
       updated_at = excluded.updated_at,
       version = weekend_drafts.version + 1`,
    [
      input.weekendKey,
      input.saturdayDate,
      input.sundayDate,
      input.payload,
      input.updatedBy,
      input.updatedByName,
      now,
      input.weekendKey,
    ],
  )
}

/** Limpia el borrador del finde (al Guardar). */
export async function clearWeekendDraft(weekendKey: string): Promise<void> {
  try {
    await mutate("DELETE FROM weekend_drafts WHERE weekend_key = ?", [weekendKey])
  } catch {
    // Sin tabla no hay nada que limpiar.
  }
}
