/**
 * Parte diario de guardia (migration 063) — runs del worker + caché de datos
 * curiosos. Sin UI: la rotación vive en código y acá queda lo calculado y lo
 * enviado, una fila por fecha ART.
 */
import { createHash, randomUUID } from "node:crypto"

import { mutate, query, queryOne } from "../query"

export type DailyGuardiaStatus = "pending" | "posted" | "skipped" | "error"

export type DailyGuardiaPost = {
  calendarDate: string
  businessDayIndex: number
  supersGroupKey: string
  supersLabel: string
  ignawebGroupKey: string
  ignawebLabel: string
  funFactId: string | null
  /** La API del dato ya se intentó (falló): el próximo run sale sin dato. */
  funFactAttempted: boolean
  slackChannelId: string
  slackTs: string | null
  status: DailyGuardiaStatus
  error: string | null
  renderedText: string | null
  requestedBy: string
  createdAt: string
  postedAt: string | null
}

type DailyGuardiaPostRow = {
  calendar_date: string
  business_day_index: number
  supers_group_key: string
  supers_label: string
  ignaweb_group_key: string
  ignaweb_label: string
  fun_fact_id: string | null
  fun_fact_attempted: number | null
  slack_channel_id: string
  slack_ts: string | null
  status: DailyGuardiaStatus
  error: string | null
  rendered_text: string | null
  requested_by: string
  created_at: string
  posted_at: string | null
}

function toPost(row: DailyGuardiaPostRow): DailyGuardiaPost {
  return {
    calendarDate: row.calendar_date,
    businessDayIndex: Number(row.business_day_index),
    supersGroupKey: row.supers_group_key,
    supersLabel: row.supers_label,
    ignawebGroupKey: row.ignaweb_group_key,
    ignawebLabel: row.ignaweb_label,
    funFactId: row.fun_fact_id,
    funFactAttempted: Number(row.fun_fact_attempted ?? 0) === 1,
    slackChannelId: row.slack_channel_id,
    slackTs: row.slack_ts,
    status: row.status,
    error: row.error,
    renderedText: row.rendered_text,
    requestedBy: row.requested_by,
    createdAt: row.created_at,
    postedAt: row.posted_at,
  }
}

export async function getDailyGuardiaPost(calendarDate: string): Promise<DailyGuardiaPost | undefined> {
  const row = await queryOne<DailyGuardiaPostRow>(
    "SELECT * FROM daily_guardia_posts WHERE calendar_date = ?",
    [calendarDate],
  )
  return row ? toPost(row) : undefined
}

/**
 * Reserva idempotente la fila del día.
 *
 * La propiedad es el RESULTADO del statement, nunca una relectura: el
 * `INSERT ... ON CONFLICT (calendar_date) DO NOTHING` lo gana (affected rows = 1)
 * el caller que CREÓ la fila. El que chocó no creó nada y recibe `undefined`, así
 * que no puede publicar sobre una fila ajena. La versión anterior releía y
 * devolvía la fila a AMBOS callers: dos invocaciones concurrentes posteaban.
 *
 * Una fila de un run PREVIO es retomable solo si aquel run la cedió
 * explícitamente: `status = 'error'` (falló el post de Slack) o
 * `status = 'pending' AND fun_fact_attempted = 1` (se intentó la API del dato y
 * el run se postergó). Una fila nueva creada en paralelo es `pending` con
 * `fun_fact_attempted = 0`: el caller que perdió el INSERT recibe `undefined` y
 * saltea, en vez de retomar una fila que no le pertenece. Con un solo caller el
 * comportamiento no cambia: crea la fila o retoma una cedida.
 *
 * RESIDUAL (U4b): retomar una fila cedida NO es exclusivo. Sin un estado
 * `running` ni una columna de lease (`posting_at`) no hay forma durable de
 * distinguir dos invocaciones concurrentes, así que ambas pueden retomarla y
 * publicar el mismo día. La forma que faltaría es `status = 'running'` con su
 * CHECK ampliado (o una columna `posting_at`), puesta de forma atómica por el
 * UPDATE de retoma.
 */
export async function claimDailyGuardiaPost(input: {
  calendarDate: string
  businessDayIndex: number
  supersGroupKey: string
  supersLabel: string
  ignawebGroupKey: string
  ignawebLabel: string
  slackChannelId: string
  requestedBy?: string
}): Promise<DailyGuardiaPost | undefined> {
  const created = await mutate(
    `INSERT INTO daily_guardia_posts
      (calendar_date, business_day_index, supers_group_key, supers_label, ignaweb_group_key, ignaweb_label, slack_channel_id, requested_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (calendar_date) DO NOTHING`,
    [
      input.calendarDate,
      input.businessDayIndex,
      input.supersGroupKey,
      input.supersLabel,
      input.ignawebGroupKey,
      input.ignawebLabel,
      input.slackChannelId,
      input.requestedBy ?? "worker",
      new Date().toISOString(),
    ],
  )
  if (created > 0) {
    const post = await getDailyGuardiaPost(input.calendarDate)
    if (!post) throw new Error("No se pudo reservar el parte diario")
    return post
  }
  // Choque: solo una fila cedida por un run previo es retomable. El UPDATE
  // no-op hace de claim y devuelve las filas matcheadas (affected rows).
  const resumed = await mutate(
    `UPDATE daily_guardia_posts SET error = error
     WHERE calendar_date = ? AND status <> 'posted'
       AND (status = 'error' OR fun_fact_attempted = 1)`,
    [input.calendarDate],
  )
  if (resumed === 0) return undefined
  return getDailyGuardiaPost(input.calendarDate)
}

export async function completeDailyGuardiaPost(
  calendarDate: string,
  input: {
    ok: boolean
    slackTs?: string | null
    funFactId?: string | null
    renderedText?: string | null
    error?: string | null
  },
): Promise<void> {
  const now = new Date().toISOString()
  await mutate(
    `UPDATE daily_guardia_posts
     SET status = ?, slack_ts = COALESCE(?, slack_ts), fun_fact_id = COALESCE(?, fun_fact_id),
         rendered_text = COALESCE(?, rendered_text), error = ?, posted_at = CASE WHEN ? = 'posted' THEN ? ELSE posted_at END
     WHERE calendar_date = ?`,
    [
      input.ok ? "posted" : "error",
      input.slackTs ?? null,
      input.funFactId ?? null,
      input.renderedText ?? null,
      input.error ?? null,
      input.ok ? "posted" : "error",
      now,
      calendarDate,
    ],
  )
  if (input.ok && input.funFactId) {
    await mutate(
      "UPDATE daily_guardia_fun_facts SET use_count = use_count + 1, last_used_at = ? WHERE id = ?",
      [now, input.funFactId],
    )
  }
}

/**
 * Marca que el dato curioso ya se intentó (y falló) sin postear: la fila
 * sigue pending y el próximo run sale sin dato, sin reintentar la API.
 */
export async function markDailyGuardiaFactAttempted(
  calendarDate: string,
  error: string,
): Promise<void> {
  await mutate(
    "UPDATE daily_guardia_posts SET fun_fact_attempted = 1, error = ? WHERE calendar_date = ?",
    [error, calendarDate],
  )
}

/**
 * Borra el parte de una fecha. Solo para reenvío manual operativo
 * (`daily-guardia-once.ts --force`): el mensaje ya enviado queda en el
 * historial de Slack, pero la fila se regenera con los datos corregidos.
 */
export async function deleteDailyGuardiaPost(calendarDate: string): Promise<void> {
  await mutate("DELETE FROM daily_guardia_posts WHERE calendar_date = ?", [calendarDate])
}

export async function markDailyGuardiaSkipped(calendarDate: string, reason: string): Promise<void> {
  await mutate(
    `INSERT INTO daily_guardia_posts (calendar_date, business_day_index, supers_group_key, supers_label, ignaweb_group_key, ignaweb_label, slack_channel_id, status, error, requested_by, created_at)
     VALUES (?, -1, '', '', '', '', '', 'skipped', ?, 'worker', ?)
     ON CONFLICT (calendar_date) DO UPDATE SET status = 'skipped', error = excluded.error`,
    [calendarDate, reason, new Date().toISOString()],
  )
}

export function hashFunFact(text: string): string {
  return createHash("sha256").update(text.replace(/\s+/g, " ").trim()).digest("hex")
}

/**
 * Guarda el dato curioso una sola vez por hash y devuelve su id. El contador
 * de usos se mueve al completar el post, no al guardarlo.
 */
export async function upsertDailyGuardiaFunFact(input: {
  factText: string
  lang?: string
  source?: string | null
}): Promise<{ id: string; created: boolean }> {
  const factText = input.factText.replace(/\s+/g, " ").trim()
  if (!factText) throw new Error("Dato curioso vacío")
  const hash = hashFunFact(factText)
  const existing = await queryOne<{ id: string }>(
    "SELECT id FROM daily_guardia_fun_facts WHERE fact_hash = ?",
    [hash],
  )
  if (existing) return { id: existing.id, created: false }
  const id = randomUUID()
  await mutate(
    `INSERT INTO daily_guardia_fun_facts (id, fact_text, fact_hash, lang, source, first_seen_at, use_count)
     VALUES (?, ?, ?, ?, ?, ?, 0)`,
    [id, factText, hash, input.lang ?? "es", input.source ?? null, new Date().toISOString()],
  )
  return { id, created: true }
}

export async function listDailyGuardiaPosts(limit = 30): Promise<DailyGuardiaPost[]> {
  const rows = await query<DailyGuardiaPostRow>(
    "SELECT * FROM daily_guardia_posts ORDER BY calendar_date DESC LIMIT ?",
    [Math.max(1, Math.min(100, limit))],
  )
  return rows.map(toPost)
}
