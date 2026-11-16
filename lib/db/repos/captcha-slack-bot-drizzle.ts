/**
 * Captcha Slack bot repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/captcha-slack-bot.ts (migration 100):
 * singleton config, editable template bank per kind and sent-message history.
 * Upserts use the same conflict targets as the libsql statements and the
 * boolean-ish columns stay INTEGER 0/1 in the database, mapped to booleans at
 * the edges. The libsql functions stay the live path — nothing here is called
 * by production code yet (see lib/db/driver.ts).
 *
 * `normalizeCaptchaBotKind` and `CAPTCHA_BOT_CONFIG_DEFAULTS` are mirrored
 * locally instead of imported from the libsql sibling: a runtime import from a
 * *-drizzle.ts module to its libsql repo is a driver-boundary crossing
 * (tests/db-driver-boundaries.test.ts), and this module may not add one. The
 * facade re-exports the originals untouched, so the public API has a single
 * source of truth.
 */
import { randomUUID } from "node:crypto";

import { asc, desc, eq, sql } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { captchaBotConfig, captchaBotMessages, captchaBotTemplates } from "../drizzle-schema";
import type {
  CaptchaBotConfig,
  CaptchaBotKind,
  CaptchaBotMessage,
  CaptchaBotTemplate,
} from "./captcha-slack-bot";
import { normalizeRowTimestamps } from "./normalize-row";

/** Normaliza un kind crudo (incluye el legacy `ranking`) a la unión actual. */
function normalizeKind(kind: string): CaptchaBotKind {
  if (kind === "pending") return "pending";
  if (kind === "ranking_cierre") return "ranking_cierre";
  return "ranking_temporal";
}

const CONFIG_SINGLETON = "singleton";

/** Defaults de la config (sin insertar), espejo de CAPTCHA_BOT_CONFIG_DEFAULTS. */
const CONFIG_DEFAULTS: CaptchaBotConfig = {
  id: CONFIG_SINGLETON,
  channelId: null,
  enabled: true,
  rankingEnabled: true,
  pendingThreshold: 10,
  pendingAbove: false,
  weekdayTemporal: "11:15",
  weekdayCierre: "17:00",
  saturdayCut: "12:00",
  updatedBy: null,
  updatedAt: null,
};

type ConfigDbRow = typeof captchaBotConfig.$inferSelect;
type TemplateDbRow = typeof captchaBotTemplates.$inferSelect;
type MessageDbRow = typeof captchaBotMessages.$inferSelect;

function toConfig(row: ConfigDbRow): CaptchaBotConfig {
  return normalizeRowTimestamps({
    id: row.id,
    channelId: row.channelId,
    enabled: row.enabled !== 0,
    rankingEnabled: row.rankingEnabled !== 0,
    pendingThreshold: Number(row.pendingThreshold),
    pendingAbove: row.pendingAbove !== 0,
    weekdayTemporal: row.weekdayTemporal,
    weekdayCierre: row.weekdayCierre,
    saturdayCut: row.saturdayCut,
    updatedBy: row.updatedBy,
    updatedAt: row.updatedAt,
  });
}

function toTemplate(row: TemplateDbRow): CaptchaBotTemplate {
  return normalizeRowTimestamps({
    id: row.id,
    kind: normalizeKind(row.kind),
    body: row.body,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

function toMessage(row: MessageDbRow): CaptchaBotMessage {
  const status = row.status === "ok" || row.status === "error" ? row.status : "pending";
  return normalizeRowTimestamps({
    id: row.id,
    kind: normalizeKind(row.kind),
    slot: row.slot,
    templateId: row.templateId,
    text: row.text,
    channelId: row.channelId,
    status,
    error: row.error,
    createdAt: row.createdAt,
  });
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/** Config del bot; defaults si todavía no se guardó (no inserta). */
export async function getCaptchaBotConfigDrizzle(): Promise<CaptchaBotConfig> {
  const rows = await getDrizzleDb()
    .select()
    .from(captchaBotConfig)
    .where(eq(captchaBotConfig.id, CONFIG_SINGLETON));
  return rows[0] ? toConfig(rows[0]) : { ...CONFIG_DEFAULTS };
}

/** Upsert del singleton; solo pisa las claves presentes en `input`. */
export async function upsertCaptchaBotConfigDrizzle(
  input: Partial<Omit<CaptchaBotConfig, "id">>,
  updatedBy: string | null,
): Promise<CaptchaBotConfig> {
  const current = await getCaptchaBotConfigDrizzle();
  const merged: CaptchaBotConfig = {
    ...current,
    ...input,
    id: CONFIG_SINGLETON,
    updatedBy,
    updatedAt: new Date().toISOString(),
  };
  const channelId = merged.channelId && merged.channelId.trim() ? merged.channelId.trim() : null;
  await getDrizzleDb()
    .insert(captchaBotConfig)
    .values({
      id: CONFIG_SINGLETON,
      channelId,
      enabled: merged.enabled ? 1 : 0,
      rankingEnabled: merged.rankingEnabled ? 1 : 0,
      pendingThreshold: Math.max(0, Math.trunc(merged.pendingThreshold)),
      pendingAbove: merged.pendingAbove ? 1 : 0,
      weekdayTemporal: merged.weekdayTemporal,
      weekdayCierre: merged.weekdayCierre,
      saturdayCut: merged.saturdayCut,
      updatedBy,
      updatedAt: merged.updatedAt,
    })
    .onConflictDoUpdate({
      target: captchaBotConfig.id,
      set: {
        channelId: sql`excluded.channel_id`,
        enabled: sql`excluded.enabled`,
        rankingEnabled: sql`excluded.ranking_enabled`,
        pendingThreshold: sql`excluded.pending_threshold`,
        pendingAbove: sql`excluded.pending_above`,
        weekdayTemporal: sql`excluded.weekday_temporal`,
        weekdayCierre: sql`excluded.weekday_cierre`,
        saturdayCut: sql`excluded.saturday_cut`,
        updatedBy: sql`excluded.updated_by`,
        updatedAt: sql`excluded.updated_at`,
      },
    });
  return merged;
}

/** Persiste solo el estado edge-triggered (si la última lectura estaba >umbral). */
export async function setCaptchaBotPendingAboveDrizzle(above: boolean): Promise<void> {
  await getDrizzleDb()
    .update(captchaBotConfig)
    .set({ pendingAbove: above ? 1 : 0 })
    .where(eq(captchaBotConfig.id, CONFIG_SINGLETON));
}

// ---------------------------------------------------------------------------
// Plantillas
// ---------------------------------------------------------------------------

/** Plantillas, opcionalmente filtradas por tipo (más nuevas primero). */
export async function listCaptchaBotTemplatesDrizzle(kind?: CaptchaBotKind): Promise<CaptchaBotTemplate[]> {
  const db = getDrizzleDb();
  const rows = kind
    ? await db
        .select()
        .from(captchaBotTemplates)
        .where(eq(captchaBotTemplates.kind, kind))
        .orderBy(asc(captchaBotTemplates.createdAt), asc(captchaBotTemplates.id))
    : await db
        .select()
        .from(captchaBotTemplates)
        .orderBy(asc(captchaBotTemplates.kind), asc(captchaBotTemplates.createdAt), asc(captchaBotTemplates.id));
  return rows.map(toTemplate);
}

export async function getCaptchaBotTemplateDrizzle(id: string): Promise<CaptchaBotTemplate | undefined> {
  const rows = await getDrizzleDb().select().from(captchaBotTemplates).where(eq(captchaBotTemplates.id, id));
  return rows[0] ? toTemplate(rows[0]) : undefined;
}

export async function insertCaptchaBotTemplateDrizzle(input: {
  kind: CaptchaBotKind;
  body: string;
  createdBy: string | null;
}): Promise<CaptchaBotTemplate> {
  const id = randomUUID();
  const now = new Date().toISOString();
  const inserted = await getDrizzleDb()
    .insert(captchaBotTemplates)
    .values({ id, kind: input.kind, body: input.body, createdBy: input.createdBy, createdAt: now, updatedAt: now })
    .returning();
  const row = inserted[0];
  if (!row) throw new Error(`Plantilla ${id} no se pudo leer tras insertar.`);
  return toTemplate(row);
}

export async function updateCaptchaBotTemplateDrizzle(id: string, body: string): Promise<boolean> {
  const updated = await getDrizzleDb()
    .update(captchaBotTemplates)
    .set({ body, updatedAt: new Date().toISOString() })
    .where(eq(captchaBotTemplates.id, id))
    .returning({ id: captchaBotTemplates.id });
  return updated.length > 0;
}

export async function deleteCaptchaBotTemplateDrizzle(id: string): Promise<boolean> {
  const deleted = await getDrizzleDb()
    .delete(captchaBotTemplates)
    .where(eq(captchaBotTemplates.id, id))
    .returning({ id: captchaBotTemplates.id });
  return deleted.length > 0;
}

// ---------------------------------------------------------------------------
// Mensajes / idempotencia
// ---------------------------------------------------------------------------

/**
 * Reserva el slot de un corte de ranking. Devuelve true si lo tomó (primera
 * vez) o false si ya existía — el caller NO debe postear de nuevo.
 */
export async function claimCaptchaBotRankingSlotDrizzle(slot: string, kind: CaptchaBotKind): Promise<boolean> {
  const claimed = await getDrizzleDb()
    .insert(captchaBotMessages)
    .values({
      id: randomUUID(),
      kind,
      slot,
      templateId: null,
      text: "",
      channelId: null,
      status: "pending",
      error: null,
      createdAt: new Date().toISOString(),
    })
    .onConflictDoNothing({ target: captchaBotMessages.slot })
    .returning({ id: captchaBotMessages.id });
  return claimed.length > 0;
}

/** Cierra el mensaje de un slot (ok/error) con el texto y la plantilla usados. */
export async function finalizeCaptchaBotMessageDrizzle(
  slot: string,
  input: {
    status: "ok" | "error";
    text: string;
    templateId: string | null;
    channelId: string | null;
    error: string | null;
  },
): Promise<void> {
  await getDrizzleDb()
    .update(captchaBotMessages)
    .set({
      status: input.status,
      text: input.text,
      templateId: input.templateId,
      channelId: input.channelId,
      error: input.error,
    })
    .where(eq(captchaBotMessages.slot, slot));
}

/** Registra un aviso de pendientes (slot único por evento; nunca colisiona). */
export async function recordCaptchaBotPendingDrizzle(input: {
  text: string;
  templateId: string | null;
  channelId: string | null;
  status: "ok" | "error";
  error: string | null;
}): Promise<void> {
  const now = new Date().toISOString();
  await getDrizzleDb().insert(captchaBotMessages).values({
    id: randomUUID(),
    kind: "pending",
    slot: `pending|${now}`,
    templateId: input.templateId,
    text: input.text,
    channelId: input.channelId,
    status: input.status,
    error: input.error,
    createdAt: now,
  });
}

/** Registra un envío MANUAL del ranking (slot propio; no compite con los cortes). */
export async function recordCaptchaBotRankingManualDrizzle(input: {
  kind: CaptchaBotKind;
  text: string;
  templateId: string | null;
  channelId: string | null;
  status: "ok" | "error";
  error: string | null;
}): Promise<void> {
  const now = new Date().toISOString();
  await getDrizzleDb().insert(captchaBotMessages).values({
    id: randomUUID(),
    kind: input.kind,
    slot: `ranking_manual|${now}`,
    templateId: input.templateId,
    text: input.text,
    channelId: input.channelId,
    status: input.status,
    error: input.error,
    createdAt: now,
  });
}

/** Último mensaje (opcional por tipo) — para no repetir la plantilla anterior. */
export async function lastCaptchaBotMessageDrizzle(kind?: CaptchaBotKind): Promise<CaptchaBotMessage | undefined> {
  const db = getDrizzleDb();
  const rows = kind
    ? await db
        .select()
        .from(captchaBotMessages)
        .where(eq(captchaBotMessages.kind, kind))
        .orderBy(desc(captchaBotMessages.createdAt), desc(captchaBotMessages.id))
        .limit(1)
    : await db
        .select()
        .from(captchaBotMessages)
        .orderBy(desc(captchaBotMessages.createdAt), desc(captchaBotMessages.id))
        .limit(1);
  return rows[0] ? toMessage(rows[0]) : undefined;
}

/** Historial de mensajes (más nuevos primero). */
export async function listCaptchaBotMessagesDrizzle(limit = 50): Promise<CaptchaBotMessage[]> {
  const rows = await getDrizzleDb()
    .select()
    .from(captchaBotMessages)
    .orderBy(desc(captchaBotMessages.createdAt), desc(captchaBotMessages.id))
    .limit(limit);
  return rows.map(toMessage);
}
