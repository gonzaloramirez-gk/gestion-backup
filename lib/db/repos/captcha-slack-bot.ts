/**
 * Repositorio del bot de Slack de captchas (migration 100) — config singleton,
 * banco de plantillas por tipo e historial de mensajes.
 *
 * Los tipos de fila viven acá (mismo patrón que captcha-tasks.ts) porque las
 * tablas se agregaron después del schema tipado. La config es una fila única
 * (`id = 'singleton'`); si no existe, `getCaptchaBotConfig` devuelve los
 * defaults sin insertar (el primer guardado hace el upsert).
 */
import { randomUUID } from "node:crypto"

import { mutate, query, queryOne } from "../query"

/** Tipo de mensaje: ranking de completed o aviso de pendientes. */
export type CaptchaBotKind = "ranking" | "pending"

export type CaptchaBotConfig = {
  id: string
  channelId: string | null
  enabled: boolean
  pendingThreshold: number
  pendingAbove: boolean
  weekdayTemporal: string
  weekdayCierre: string
  saturdayCut: string
  updatedBy: string | null
  updatedAt: string | null
}

export type CaptchaBotTemplate = {
  id: string
  kind: CaptchaBotKind
  body: string
  createdBy: string | null
  createdAt: string
  updatedAt: string
}

export type CaptchaBotMessage = {
  id: string
  kind: CaptchaBotKind
  slot: string
  templateId: string | null
  text: string
  channelId: string | null
  status: "pending" | "ok" | "error"
  error: string | null
  createdAt: string
}

type CaptchaBotConfigRow = {
  id: string
  channel_id: string | null
  enabled: number
  pending_threshold: number
  pending_above: number
  weekday_temporal: string
  weekday_cierre: string
  saturday_cut: string
  updated_by: string | null
  updated_at: string | null
}

type CaptchaBotTemplateRow = {
  id: string
  kind: string
  body: string
  created_by: string | null
  created_at: string
  updated_at: string
}

type CaptchaBotMessageRow = {
  id: string
  kind: string
  slot: string
  template_id: string | null
  text: string
  channel_id: string | null
  status: string
  error: string | null
  created_at: string
}

const CONFIG_SINGLETON = "singleton"

export const CAPTCHA_BOT_CONFIG_DEFAULTS: CaptchaBotConfig = {
  id: CONFIG_SINGLETON,
  channelId: null,
  enabled: true,
  pendingThreshold: 10,
  pendingAbove: false,
  weekdayTemporal: "11:15",
  weekdayCierre: "17:00",
  saturdayCut: "12:00",
  updatedBy: null,
  updatedAt: null,
}

function toConfig(row: CaptchaBotConfigRow): CaptchaBotConfig {
  return {
    id: row.id,
    channelId: row.channel_id,
    enabled: row.enabled !== 0,
    pendingThreshold: Number(row.pending_threshold),
    pendingAbove: row.pending_above !== 0,
    weekdayTemporal: row.weekday_temporal,
    weekdayCierre: row.weekday_cierre,
    saturdayCut: row.saturday_cut,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  }
}

function toTemplate(row: CaptchaBotTemplateRow): CaptchaBotTemplate {
  return {
    id: row.id,
    kind: row.kind === "pending" ? "pending" : "ranking",
    body: row.body,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function toMessage(row: CaptchaBotMessageRow): CaptchaBotMessage {
  const status = row.status === "ok" || row.status === "error" ? row.status : "pending"
  return {
    id: row.id,
    kind: row.kind === "pending" ? "pending" : "ranking",
    slot: row.slot,
    templateId: row.template_id,
    text: row.text,
    channelId: row.channel_id,
    status,
    error: row.error,
    createdAt: row.created_at,
  }
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/** Config del bot; defaults si todavía no se guardó (no inserta). */
export async function getCaptchaBotConfig(): Promise<CaptchaBotConfig> {
  const row = await queryOne<CaptchaBotConfigRow>("SELECT * FROM captcha_bot_config WHERE id = ?", [
    CONFIG_SINGLETON,
  ])
  return row ? toConfig(row) : { ...CAPTCHA_BOT_CONFIG_DEFAULTS }
}

/** Upsert del singleton; solo pisa las claves presentes en `input`. */
export async function upsertCaptchaBotConfig(
  input: Partial<Omit<CaptchaBotConfig, "id">>,
  updatedBy: string | null,
): Promise<CaptchaBotConfig> {
  const current = await getCaptchaBotConfig()
  const merged: CaptchaBotConfig = { ...current, ...input, id: CONFIG_SINGLETON, updatedBy, updatedAt: new Date().toISOString() }
  const channelId = merged.channelId && merged.channelId.trim() ? merged.channelId.trim() : null
  await mutate(
    `INSERT INTO captcha_bot_config
       (id, channel_id, enabled, pending_threshold, pending_above, weekday_temporal, weekday_cierre, saturday_cut, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       channel_id = excluded.channel_id,
       enabled = excluded.enabled,
       pending_threshold = excluded.pending_threshold,
       pending_above = excluded.pending_above,
       weekday_temporal = excluded.weekday_temporal,
       weekday_cierre = excluded.weekday_cierre,
       saturday_cut = excluded.saturday_cut,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
    [
      CONFIG_SINGLETON,
      channelId,
      merged.enabled ? 1 : 0,
      Math.max(0, Math.trunc(merged.pendingThreshold)),
      merged.pendingAbove ? 1 : 0,
      merged.weekdayTemporal,
      merged.weekdayCierre,
      merged.saturdayCut,
      updatedBy,
      merged.updatedAt,
    ],
  )
  return merged
}

/** Persiste solo el estado edge-triggered (si la última lectura estaba >umbral). */
export async function setCaptchaBotPendingAbove(above: boolean): Promise<void> {
  await mutate("UPDATE captcha_bot_config SET pending_above = ? WHERE id = ?", [above ? 1 : 0, CONFIG_SINGLETON])
}

// ---------------------------------------------------------------------------
// Plantillas
// ---------------------------------------------------------------------------

/** Plantillas, opcionalmente filtradas por tipo (más nuevas primero). */
export async function listCaptchaBotTemplates(kind?: CaptchaBotKind): Promise<CaptchaBotTemplate[]> {
  const rows = kind
    ? await query<CaptchaBotTemplateRow>(
        "SELECT * FROM captcha_bot_templates WHERE kind = ? ORDER BY created_at ASC, id ASC",
        [kind],
      )
    : await query<CaptchaBotTemplateRow>(
        "SELECT * FROM captcha_bot_templates ORDER BY kind ASC, created_at ASC, id ASC",
      )
  return rows.map(toTemplate)
}

export async function getCaptchaBotTemplate(id: string): Promise<CaptchaBotTemplate | undefined> {
  const row = await queryOne<CaptchaBotTemplateRow>("SELECT * FROM captcha_bot_templates WHERE id = ?", [id])
  return row ? toTemplate(row) : undefined
}

export async function insertCaptchaBotTemplate(input: {
  kind: CaptchaBotKind
  body: string
  createdBy: string | null
}): Promise<CaptchaBotTemplate> {
  const id = randomUUID()
  const now = new Date().toISOString()
  await mutate(
    `INSERT INTO captcha_bot_templates (id, kind, body, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [id, input.kind, input.body, input.createdBy, now, now],
  )
  const row = await queryOne<CaptchaBotTemplateRow>("SELECT * FROM captcha_bot_templates WHERE id = ?", [id])
  if (!row) throw new Error(`Plantilla ${id} no se pudo leer tras insertar.`)
  return toTemplate(row)
}

export async function updateCaptchaBotTemplate(id: string, body: string): Promise<boolean> {
  const changes = await mutate(
    "UPDATE captcha_bot_templates SET body = ?, updated_at = ? WHERE id = ?",
    [body, new Date().toISOString(), id],
  )
  return changes > 0
}

export async function deleteCaptchaBotTemplate(id: string): Promise<boolean> {
  const changes = await mutate("DELETE FROM captcha_bot_templates WHERE id = ?", [id])
  return changes > 0
}

/** Plantillas default por tipo (se siembran solo si ese tipo está vacío). */
const DEFAULT_TEMPLATES: Record<CaptchaBotKind, string[]> = {
  ranking: [
    "🏁 *Ranking captcha* — {fecha} {hora}\n\n{ranking}\n\nTotal del día: *{total}* completed entre {participantes} personas.",
    "📊 Corte captcha de las {hora}\n\n{ranking}\n\n_{total} completadas · {participantes} participantes_",
    "Top del día — captcha {fecha}\n\n{ranking}\n\n¡Buen ritmo! 🚀",
  ],
  pending: [
    "⚠️ *Captcha*: hay *{pendientes}* tareas pendientes (umbral {umbral}). Hora: {hora}.",
    "🚨 Se acumularon *{pendientes}* captchas sin tomar a las {hora} (más de {umbral}).",
    "Ojo: la cola de captcha está en *{pendientes}* pendientes ({fecha} {hora}).",
  ],
}

/** Siembra las plantillas default de un tipo solo si ese tipo no tiene ninguna. */
export async function seedCaptchaBotTemplatesIfEmpty(): Promise<void> {
  for (const kind of ["ranking", "pending"] as const) {
    const existing = await queryOne<{ n: number }>(
      "SELECT COUNT(*) AS n FROM captcha_bot_templates WHERE kind = ?",
      [kind],
    )
    if ((existing?.n ?? 0) > 0) continue
    for (const body of DEFAULT_TEMPLATES[kind]) {
      await insertCaptchaBotTemplate({ kind, body, createdBy: null })
    }
  }
}

// ---------------------------------------------------------------------------
// Mensajes / idempotencia
// ---------------------------------------------------------------------------

/**
 * Reserva el slot de un corte de ranking. Devuelve true si lo tomó (primera
 * vez) o false si ya existía — el caller NO debe postear de nuevo.
 */
export async function claimCaptchaBotRankingSlot(slot: string): Promise<boolean> {
  const changes = await mutate(
    `INSERT INTO captcha_bot_messages (id, kind, slot, template_id, text, channel_id, status, error, created_at)
     VALUES (?, 'ranking', ?, NULL, '', NULL, 'pending', NULL, ?)
     ON CONFLICT (slot) DO NOTHING`,
    [randomUUID(), slot, new Date().toISOString()],
  )
  return changes > 0
}

/** Cierra el mensaje de un slot (ok/error) con el texto y la plantilla usados. */
export async function finalizeCaptchaBotMessage(
  slot: string,
  input: {
    status: "ok" | "error"
    text: string
    templateId: string | null
    channelId: string | null
    error: string | null
  },
): Promise<void> {
  await mutate(
    "UPDATE captcha_bot_messages SET status = ?, text = ?, template_id = ?, channel_id = ?, error = ? WHERE slot = ?",
    [input.status, input.text, input.templateId, input.channelId, input.error, slot],
  )
}

/** Registra un aviso de pendientes (slot único por evento; nunca colisiona). */
export async function recordCaptchaBotPending(input: {
  text: string
  templateId: string | null
  channelId: string | null
  status: "ok" | "error"
  error: string | null
}): Promise<void> {
  await mutate(
    `INSERT INTO captcha_bot_messages (id, kind, slot, template_id, text, channel_id, status, error, created_at)
     VALUES (?, 'pending', ?, ?, ?, ?, ?, ?, ?)`,
    [
      randomUUID(),
      `pending|${new Date().toISOString()}`,
      input.templateId,
      input.text,
      input.channelId,
      input.status,
      input.error,
      new Date().toISOString(),
    ],
  )
}

/** Registra un envío MANUAL del ranking (slot propio; no compite con los cortes). */
export async function recordCaptchaBotRankingManual(input: {
  text: string
  templateId: string | null
  channelId: string | null
  status: "ok" | "error"
  error: string | null
}): Promise<void> {
  const now = new Date().toISOString()
  await mutate(
    `INSERT INTO captcha_bot_messages (id, kind, slot, template_id, text, channel_id, status, error, created_at)
     VALUES (?, 'ranking', ?, ?, ?, ?, ?, ?, ?)`,
    [randomUUID(), `ranking|manual|${now}`, input.templateId, input.text, input.channelId, input.status, input.error, now],
  )
}

/** Último mensaje (opcional por tipo) — para no repetir la plantilla anterior. */
export async function lastCaptchaBotMessage(kind?: CaptchaBotKind): Promise<CaptchaBotMessage | undefined> {
  const row = kind
    ? await queryOne<CaptchaBotMessageRow>(
        "SELECT * FROM captcha_bot_messages WHERE kind = ? ORDER BY created_at DESC, id DESC LIMIT 1",
        [kind],
      )
    : await queryOne<CaptchaBotMessageRow>(
        "SELECT * FROM captcha_bot_messages ORDER BY created_at DESC, id DESC LIMIT 1",
      )
  return row ? toMessage(row) : undefined
}

/** Historial de mensajes (más nuevos primero). */
export async function listCaptchaBotMessages(limit = 50): Promise<CaptchaBotMessage[]> {
  const rows = await query<CaptchaBotMessageRow>(
    "SELECT * FROM captcha_bot_messages ORDER BY created_at DESC, id DESC LIMIT ?",
    [limit],
  )
  return rows.map(toMessage)
}
