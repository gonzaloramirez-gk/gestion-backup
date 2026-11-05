/**
 * Guardias de finde repository (migration 058) — polls de disponibilidad de
 * Slack, reacciones categorizadas, asignaciones reales del finde y quotas por
 * fecha.
 *
 * Convenciones (mismas del resto de los repos): filas snake_case del schema,
 * dominio camelCase devuelto, ids randomUUID, upserts por unique key. El
 * scan de Slack (lib/services/slack-weekend-poll.ts) es el único escritor de
 * polls/reacciones; asignaciones y quotas se editan desde la app.
 *
 * El scan lee un ÚNICO canal general (ya no un mapa célula → canal): la tabla
 * histórica `weekend_channels` queda sin uso y no la toca este repo.
 */
import { randomUUID } from "node:crypto"
import { parseAvailableDays, type AvailabilityDay } from "../../domain/weekend-availability"

import { addDays, isISODate } from "../../domain/date"
import { mutate, query, queryOne } from "../query"
import { getPersonsByIds } from "./people"
import type {
  WeekendAssignmentRow,
  WeekendDraftRow,
  WeekendManualCandidateRow,
  WeekendPollReactionRow,
  WeekendPollRow,
  WeekendQuotaRow,
  WeekendSyncRequestRow,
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
  /** Tercera fecha por feriado pegado (migración 093); null = finde normal. */
  extraDate: string | null
  /**
   * Lista COMPLETA de fechas de la encuesta (migración 119), en orden
   * cronológico. Array vacío = poll viejo sin `days_json` (usar extraDate).
   */
  days: string[]
  rawText: string
  scannedAt: string
}

export type WeekendPollReaction = {
  id: string
  pollId: string
  slackUserId: string
  personId: string | null
  dayChoice: WeekendDayChoice
  availableDays?: AvailabilityDay[] | null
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
  availableDays?: AvailabilityDay[] | null
  conflict: number
}

function toPoll(row: WeekendPollRow): WeekendPoll {
  return {
    id: row.id,
    channelId: row.channel_id,
    messageTs: row.message_ts,
    saturdayDate: row.saturday_date,
    sundayDate: row.sunday_date,
    // Pre-migración 093 la columna no existe → undefined se lee como null.
    extraDate: row.extra_date ?? null,
    days: parsePollDays(row.days_json),
    rawText: row.raw_text,
    scannedAt: row.scanned_at,
  }
}

/** `days_json` → lista ISO ordenada; cualquier valor raro = [] (compat). */
function parsePollDays(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((date): date is string => typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date)).sort()
  } catch {
    return []
  }
}

function toReaction(row: WeekendPollReactionRow): WeekendPollReaction {
  return {
    id: row.id,
    pollId: row.poll_id,
    slackUserId: row.slack_user_id,
    personId: row.person_id,
    dayChoice: row.day_choice,
    availableDays: parseAvailableDays(row.available_days),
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
 * `extraDate` (migración 093) = tercera fecha por feriado pegado (opcional).
 */
export async function upsertWeekendPoll(input: {
  channelId: string
  messageTs: string
  saturdayDate: string | null
  sundayDate: string | null
  extraDate?: string | null
  /** Lista ISO completa de días de la encuesta (migración 119). */
  days?: ReadonlyArray<string> | null
  rawText: string
}): Promise<string> {
  const now = new Date().toISOString()
  const daysJson = input.days && input.days.length > 0 ? JSON.stringify([...input.days].sort()) : null
  const existing = await queryOne<Pick<WeekendPollRow, "id">>(
    "SELECT id FROM weekend_polls WHERE channel_id = ? AND message_ts = ?",
    [input.channelId, input.messageTs],
  )
  if (existing) {
    await mutate(
      "UPDATE weekend_polls SET saturday_date = ?, sunday_date = ?, extra_date = ?, days_json = ?, raw_text = ?, scanned_at = ? WHERE id = ?",
      [input.saturdayDate, input.sundayDate, input.extraDate ?? null, daysJson, input.rawText, now, existing.id],
    )
    return existing.id
  }
  const id = randomUUID()
  await mutate(
    "INSERT INTO weekend_polls (id, channel_id, message_ts, saturday_date, sunday_date, extra_date, days_json, raw_text, scanned_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      id,
      input.channelId,
      input.messageTs,
      input.saturdayDate,
      input.sundayDate,
      input.extraDate ?? null,
      daysJson,
      input.rawText,
      now,
    ],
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

/**
 * Polls recientes (más nuevos primero) — alimenta la vista /guardias.
 * El filtro OPCIONAL por canal restringe los resultados a un único canal
 * (WHERE channel_id = ?): /guardias pasa `weekendGeneralChannelId()` para que
 * los candidatos salgan SOLO del canal general y los polls viejos de los
 * canales de célula queden ignorados. Sin filtro se mantiene el contrato
 * histórico (todos los canales).
 */
export async function listWeekendPolls(limit = 20, channelId?: string): Promise<WeekendPoll[]> {
  const rows = channelId
    ? await query<WeekendPollRow>(
        "SELECT * FROM weekend_polls WHERE channel_id = ? ORDER BY scanned_at DESC, message_ts DESC LIMIT ?",
        [channelId, limit],
      )
    : await query<WeekendPollRow>(
        "SELECT * FROM weekend_polls ORDER BY scanned_at DESC, message_ts DESC LIMIT ?",
        [limit],
      )
  return rows.map(toPoll)
}

/**
 * Polls con sus reacciones agrupadas (2 queries, sin N+1). El filtro OPCIONAL
 * por canal se delega a `listWeekendPolls` (el IN de reacciones ya va por
 * poll_id, no cambia): /guardias lo usa para leer SOLO el canal general.
 */
export async function listWeekendPollsWithReactions(
  limit = 20,
  channelId?: string,
): Promise<WeekendPollWithReactions[]> {
  const polls = await listWeekendPolls(limit, channelId)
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

/** Conteo por canal: encuestas guardadas y reacciones que cuelgan de ellas. */
export type WeekendPollChannelCount = {
  channelId: string
  polls: number
  reactions: number
}

/**
 * Conteo por canal de encuestas guardadas y de las reacciones que cuelgan de
 * ellas (un solo SELECT agrupado). Lo usa el dry-run de
 * scripts/purge-weekend-polls-other-channels.ts para mostrar qué se borraría
 * antes de tocar la base. Ordenado por cantidad de polls DESC (el canal más
 * pesado primero), con channel_id ASC como desempate estable.
 */
export async function listWeekendPollChannelCounts(): Promise<WeekendPollChannelCount[]> {
  const rows = await query<{ channel_id: string; polls: number; reactions: number }>(
    `SELECT p.channel_id AS channel_id,
            COUNT(DISTINCT p.id) AS polls,
            COUNT(r.id) AS reactions
       FROM weekend_polls p
       LEFT JOIN weekend_poll_reactions r ON r.poll_id = p.id
      GROUP BY p.channel_id
      ORDER BY polls DESC, p.channel_id ASC`,
  )
  return rows.map((row) => ({
    channelId: row.channel_id,
    polls: Number(row.polls),
    reactions: Number(row.reactions),
  }))
}

/**
 * Borra TODAS las encuestas de canales distintos a `channelId` y las
 * reacciones que cuelgan de ellas. Las reacciones se borran PRIMERO porque el
 * FK de `weekend_poll_reactions.poll_id` no tiene ON DELETE CASCADE; después
 * los polls. Devuelve los conteos realmente borrados. Uso único en producción
 * tras la migración al canal general — NO toca asignaciones reales ni
 * candidatos manuales (solo polls + reacciones de Slack). Idempotente: sin
 * nada que borrar devuelve ceros. Un `channelId` vacío NO borra nada: evita el
 * borrado masivo accidental si el canal objetivo llega sin configurar.
 */
export async function deleteWeekendPollsExcept(
  channelId: string,
): Promise<{ polls: number; reactions: number }> {
  const target = channelId?.trim()
  if (!target) return { polls: 0, reactions: 0 }
  const reactions = await mutate(
    `DELETE FROM weekend_poll_reactions
      WHERE poll_id IN (SELECT id FROM weekend_polls WHERE channel_id <> ?)`,
    [target],
  )
  const polls = await mutate("DELETE FROM weekend_polls WHERE channel_id <> ?", [target])
  return { polls, reactions }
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
      "INSERT INTO weekend_poll_reactions (id, poll_id, slack_user_id, person_id, day_choice, conflict, created_at, available_days) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [
        randomUUID(),
        pollId,
        reaction.slackUserId,
        reaction.personId,
        reaction.dayChoice,
        reaction.conflict,
        now,
        reaction.availableDays == null ? null : JSON.stringify(reaction.availableDays),
      ],
    )
  }
  return persistable.length
}

/**
 * Rellena el person_id NULL de todas las reacciones guardadas de un
 * slack_user_id. Lo usa el vínculo manual de /guardias: cuando se asigna una
 * persona a un Slack ID sin reconocer, el reemplazo en las fichas ya
 * escaneadas es INMEDIATO (no espera el próximo scan). No toca filas ya
 * resueltas (WHERE person_id IS NULL). Devuelve las filas afectadas.
 */
export async function backfillWeekendReactionPerson(
  slackUserId: string,
  personId: string,
): Promise<number> {
  return mutate(
    "UPDATE weekend_poll_reactions SET person_id = ? WHERE slack_user_id = ? AND person_id IS NULL",
    [personId, slackUserId],
  )
}

/**
 * Revierte el backfill al quitar un vínculo manual: vuelve a NULL solo las
 * reacciones de ese slack_user_id que apuntaban a ESA persona (no pisa un
 * vínculo/alias resuelto a otra). Devuelve las filas afectadas.
 */
export async function clearWeekendReactionPerson(
  slackUserId: string,
  personId: string,
): Promise<number> {
  return mutate(
    "UPDATE weekend_poll_reactions SET person_id = NULL WHERE slack_user_id = ? AND person_id = ?",
    [slackUserId, personId],
  )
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

/** Borra TODAS las asignaciones de una fecha — usado por el save de /guardias (replace-all). */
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

/** Asignación de historial con el nombre de la persona ya mergeado. */
export type WeekendAssignmentWithName = {
  date: string
  personId: string
  displayName: string
  /** Supervisor de guardia ese día (migración 060). */
  isOnDuty: boolean
}

/**
 * Asignaciones de un rango con el display_name de people (fallback al
 * personId si la persona no tiene fila) y el flag `isOnDuty` (migración 060).
 * READ-ONLY: alimenta el historial "Ver anteriores" de /guardias, nunca
 * escribe. Sin asignaciones → [].
 */
export async function getWeekendAssignmentsWithNamesInRange(
  startDate: string,
  endDate: string,
): Promise<WeekendAssignmentWithName[]> {
  const assignments = await getWeekendAssignmentsInRange(startDate, endDate)
  if (assignments.length === 0) return []
  const ids = [...new Set(assignments.map((row) => row.personId))]
  const people = await getPersonsByIds(ids)
  const nameById = new Map(people.map((person) => [person.id, person.displayName]))
  return assignments.map((row) => ({
    date: row.date,
    personId: row.personId,
    displayName: nameById.get(row.personId) ?? row.personId,
    isOnDuty: row.isOnDuty,
  }))
}

/**
 * Personas que trabajaron cada día del finde ANTERIOR a referenceDate
 * (sábado vs domingo previos, ISO). Una sola query al mismo rango que
 * `getWorkedLastWeekend`, con los personIds separados por fecha de fila.
 * Rango vacío o fecha inválida → sets vacíos (nunca lanza).
 */
export async function getWorkedLastWeekendByDay(
  referenceDate: string,
): Promise<{ saturday: Set<string>; sunday: Set<string> }> {
  if (!isISODate(referenceDate)) return { saturday: new Set(), sunday: new Set() }
  const [year, month, day] = referenceDate.split("-").map(Number)
  // getDay() local: 0 = domingo … 6 = sábado. Días hasta el sábado más
  // reciente ESTRICTAMENTE anterior (domingo → 1, lunes → 2, … sábado → 7).
  const weekday = new Date(year, month - 1, day).getDay()
  const daysSinceSaturday = ((weekday + 1) % 7) || 7
  const saturday = addDays(referenceDate, -daysSinceSaturday)
  const sunday = addDays(saturday, 1)
  const assignments = await getWeekendAssignmentsInRange(saturday, sunday)
  const saturdaySet = new Set<string>()
  const sundaySet = new Set<string>()
  for (const assignment of assignments) {
    if (assignment.date === saturday) saturdaySet.add(assignment.personId)
    else if (assignment.date === sunday) sundaySet.add(assignment.personId)
  }
  return { saturday: saturdaySet, sunday: sundaySet }
}

/**
 * Personas que trabajaron el finde ANTERIOR a referenceDate (sábado + domingo
 * previos, ISO). Es la fuente de verdad de los colores de sugerencia de
 * /guardias. Rango vacío o fecha inválida → Set vacío (nunca lanza).
 */
export async function getWorkedLastWeekend(referenceDate: string): Promise<Set<string>> {
  const { saturday, sunday } = await getWorkedLastWeekendByDay(referenceDate)
  return new Set([...saturday, ...sunday])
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
// Candidatos manuales (059) — guardias sin Slack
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

/**
 * Borra TODOS los candidatos manuales (todas las células). Lo usa el ciclo de
 * vida semanal de /guardias al terminar el finde: los candidatos viejos se
 * descartan para esperar los de la próxima encuesta. Idempotente.
 */
export async function deleteAllManualCandidates(): Promise<void> {
  await mutate("DELETE FROM weekend_manual_candidates")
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

// ---------------------------------------------------------------------------
// Células reales del sistema (fix config: todas, no solo las configuradas)
// ---------------------------------------------------------------------------

function normalizeCelulaName(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

/**
 * Todas las células reales del sistema: unión de users.celula (maestro
 * canónico con o sin members activos) y weekend_manual_candidates. Ordenadas
 * en español, sin duplicados. Best-effort por fuente: una tabla sin migrar no
 * rompe la lista.
 */
export async function listAllWeekendCelulas(): Promise<string[]> {
  const found = new Map<string, string>()
  const add = (value: unknown) => {
    const name = normalizeCelulaName(value)
    if (!name) return
    const key = name.toLowerCase()
    if (!found.has(key)) found.set(key, name)
  }
  try {
    const rows = await query<{ celula: string | null }>(
      "SELECT DISTINCT celula FROM users WHERE celula IS NOT NULL",
    )
    for (const row of rows) add(row.celula)
  } catch {
    // Sin tabla users no hay maestro: se sigue con el resto.
  }
  try {
    const rows = await query<{ celula: string }>(
      "SELECT DISTINCT celula FROM weekend_manual_candidates",
    )
    for (const row of rows) add(row.celula)
  } catch {
    // Tabla aún sin migrar (pre-059): sin manuales, sin romper.
  }
  return [...found.values()].sort((a, b) => a.localeCompare(b, "es"))
}

// ---------------------------------------------------------------------------
// Cola de sync para el worker VPS (migration 062) — Vercel nunca llama a Slack
// ---------------------------------------------------------------------------

export type WeekendSyncKind = "scan" | "post"

export type WeekendSyncRequest = {
  id: string
  kind: WeekendSyncKind
  status: "pending" | "running" | "done" | "error"
  payload: string
  requestedBy: string | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  result: string | null
}

function toSyncRequest(row: WeekendSyncRequestRow): WeekendSyncRequest {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    payload: row.payload,
    requestedBy: row.requested_by,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    result: row.result,
  }
}

/** Último scan persistido por el worker (MAX scanned_at) — null sin polls. */
export async function getLastWeekendScanAt(): Promise<string | null> {
  try {
    const row = await queryOne<{ last: string | null }>(
      "SELECT MAX(scanned_at) AS last FROM weekend_polls",
    )
    return row?.last ?? null
  } catch {
    return null
  }
}

export type WeekendSyncStatus = {
  lastScannedAt: string | null
  pending: boolean
  pendingCreatedAt: string | null
  pendingCount: number
}

/** Estado para la UI de Vercel: último sync del worker + pedido pendiente. */
export async function getWeekendSyncStatus(): Promise<WeekendSyncStatus> {
  const lastScannedAt = await getLastWeekendScanAt()
  try {
    const row = await queryOne<{ n: number; last: string | null }>(
      "SELECT COUNT(*) AS n, MAX(created_at) AS last FROM weekend_sync_requests WHERE status IN ('pending','running')",
    )
    const pendingCount = Number(row?.n ?? 0)
    return {
      lastScannedAt,
      pending: pendingCount > 0,
      pendingCreatedAt: row?.last ?? null,
      pendingCount,
    }
  } catch {
    return { lastScannedAt, pending: false, pendingCreatedAt: null, pendingCount: 0 }
  }
}

/**
 * Encola un pedido de scan (idempotente: si ya hay uno pendiente/running lo
 * devuelve sin duplicar). Vercel solo escribe esta fila, nunca llama a Slack.
 */
export async function requestWeekendScan(requestedBy: string | null): Promise<WeekendSyncRequest> {
  const existing = await queryOne<WeekendSyncRequestRow>(
    "SELECT * FROM weekend_sync_requests WHERE kind = 'scan' AND status IN ('pending','running') ORDER BY created_at ASC LIMIT 1",
  ).catch(() => undefined)
  if (existing) return toSyncRequest(existing)
  const now = new Date().toISOString()
  const id = randomUUID()
  await mutate(
    "INSERT INTO weekend_sync_requests (id, kind, status, payload, requested_by, created_at) VALUES (?, 'scan', 'pending', '{}', ?, ?)",
    [id, requestedBy, now],
  )
  const row = await queryOne<WeekendSyncRequestRow>(
    "SELECT * FROM weekend_sync_requests WHERE id = ?",
    [id],
  )
  if (!row) throw new Error("No se pudo encolar el pedido de sync")
  return toSyncRequest(row)
}

/** Encola la publicación de una encuesta (el worker hace chat.postMessage). */
export async function requestWeekendPost(
  input: { channelId: string; text: string; saturdayDate: string; sundayDate: string },
  requestedBy: string | null,
): Promise<WeekendSyncRequest> {
  const now = new Date().toISOString()
  const id = randomUUID()
  await mutate(
    "INSERT INTO weekend_sync_requests (id, kind, status, payload, requested_by, created_at) VALUES (?, 'post', 'pending', ?, ?, ?)",
    [id, JSON.stringify(input), requestedBy, now],
  )
  const row = await queryOne<WeekendSyncRequestRow>(
    "SELECT * FROM weekend_sync_requests WHERE id = ?",
    [id],
  )
  if (!row) throw new Error("No se pudo encolar la publicación")
  return toSyncRequest(row)
}

/**
 * Reclama el pedido pendiente más viejo (el worker lo marca running).
 *
 * La propiedad es el RESULTADO del UPDATE condicional, no una relectura: dos
 * invocaciones concurrentes pueden hacer SELECT del MISMO `pending`; solo la
 * cuyo `UPDATE ... WHERE status = 'pending'` afecta una fila lo obtiene. La
 * perdedora afecta 0 filas y recibe `undefined`, en vez de releer la fila que
 * la ganadora ya movió a `running` y creer que la posee (esa relectura era el
 * defecto: ambas procesaban y publicaban el mismo pedido). Un solo caller no
 * cambia: el `pending` más viejo transiciona y se devuelve con la misma forma.
 */
export async function claimNextWeekendSyncRequest(): Promise<WeekendSyncRequest | undefined> {
  const next = await queryOne<WeekendSyncRequestRow>(
    "SELECT * FROM weekend_sync_requests WHERE status = 'pending' ORDER BY created_at ASC LIMIT 1",
  ).catch(() => undefined)
  if (!next) return undefined
  const now = new Date().toISOString()
  const changes = await mutate(
    "UPDATE weekend_sync_requests SET status = 'running', started_at = ? WHERE id = ? AND status = 'pending'",
    [now, next.id],
  )
  // 0 filas afectadas = otra invocación ganó este pedido; devolver su fila acá
  // se la entregaría a dos dueños.
  if (changes === 0) return undefined
  return toSyncRequest({ ...next, status: "running", started_at: now })
}

/** Marca el pedido como terminado (done/error) con resultado informativo. */
export async function completeWeekendSyncRequest(
  id: string,
  ok: boolean,
  result: string,
): Promise<void> {
  await mutate(
    "UPDATE weekend_sync_requests SET status = ?, finished_at = ?, result = ? WHERE id = ?",
    [ok ? "done" : "error", new Date().toISOString(), result.slice(0, 500), id],
  )
}
