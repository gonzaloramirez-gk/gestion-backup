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

/**
 * Duración de la lease del claim del parte diario. Se elige contra el
 * presupuesto del job (1 fecha / 30 s en la descomposición del cron): diez
 * minutos están dos órdenes de magnitud arriba de cualquier corrida viva, así
 * que una fila cuya lease venció pertenece a una corrida MUERTA y no a una
 * lenta (misma duración y misma razón que el lease del ranking de captcha,
 * `RANKING_SLOT_LEASE_MS`). Y es corta frente a la ventana operativa: el cron
 * reintenta cada minuto desde las 08:59, así que un claim abandonado a esa hora
 * se recupera todavía esa mañana, no al día siguiente.
 *
 * Espejo del mismo valor en `daily-guardia-drizzle.ts`: los dos motores deben
 * vencer la lease a la misma edad o una caída recuperada por un driver dejaría
 * de serlo por el otro.
 */
export const DAILY_GUARDIA_CLAIM_LEASE_MS = 10 * 60 * 1000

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
 * La RESERVA previa a la corrida (U4a-2): una fila `pending` con `posting_at`
 * NULL es una RESERVA que todavía no reclamó nadie — filas anteriores a la
 * migración 107, o la fila que crea el pedido manual/UI antes de las 08:59. Es
 * retomable: el PRIMER claim la toma y le escribe la lease fresca; el SEGUNDO ya
 * ve la lease fresca y NO matchea, así que una sola invocación publica. Sin esta
 * condición el claim devolvía `undefined` y el consumidor salteaba, y el parte
 * de ese día nunca salía.
 *
 * La CAÍDA entre reclamar y publicar (lease, U4b): el INSERT escribe
 * `posting_at` y cada retoma lo renueva, así que una fila cuya lease venció
 * (más vieja que `DAILY_GUARDIA_CLAIM_LEASE_MS`) pertenece a una invocación
 * muerta y la retoma la siguiente. Una fila recién reclamada por una invocación
 * viva NO es retomable por otra: `pending` con `fun_fact_attempted = 0` y lease
 * fresca no matchea ninguna de las condiciones retomables. `created_at` no sirve
 * como lease: la fila se reserva mucho antes de la corrida de las 08:59.
 *
 * RESIDUAL (U4c): retomar una fila CEDIDA (los dos motivos de siempre) NO es
 * exclusivo: dos invocaciones concurrentes pueden retomar la misma fila
 * `error` / `fun_fact_attempted = 1` y publicar las dos. La lease no puede
 * gatear esos motivos sin romper el reintento inmediato tras fallar el dato
 * (mismo proceso, segundos después). La forma que faltaría es `status =
 * 'running'` con su CHECK ampliado (prohibido acá: el CHECK se queda intacto).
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
  // `posting_at` viaja EN el INSERT: si el proceso muere justo después, el
  // reclamo ya dejó rastro y otra invocación lo recupera al vencer la lease.
  const claimedAt = new Date().toISOString()
  const created = await mutate(
    `INSERT INTO daily_guardia_posts
      (calendar_date, business_day_index, supers_group_key, supers_label, ignaweb_group_key, ignaweb_label, slack_channel_id, requested_by, created_at, posting_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      claimedAt,
      claimedAt,
    ],
  )
  if (created > 0) {
    const post = await getDailyGuardiaPost(input.calendarDate)
    if (!post) throw new Error("No se pudo reservar el parte diario")
    return post
  }
  // Choque: retomable una fila cedida por un run previo (error / dato
  // intentado), una RESERVA sin reclamar (`posting_at IS NULL`) o una lease
  // VENCIDA. El UPDATE renueva la lease y devuelve las filas matcheadas.
  const leaseCutoff = new Date(Date.now() - DAILY_GUARDIA_CLAIM_LEASE_MS).toISOString()
  const resumed = await mutate(
    `UPDATE daily_guardia_posts SET posting_at = ?
     WHERE calendar_date = ? AND status <> 'posted'
       AND (status = 'error' OR fun_fact_attempted = 1
            OR posting_at IS NULL OR posting_at < ?)`,
    [claimedAt, input.calendarDate, leaseCutoff],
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
