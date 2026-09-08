/**
 * Slack person links repository (migration 058) — vínculo manual
 * slack_user_id → persona. Fallback del matching de identidad del scan de
 * encuestas de guaridas: users.info(email) → people.google_email primero;
 * si no hay email o no matchea, se consulta este vínculo.
 *
 * Igual que rpc_person_links (053): el vínculo NUNCA pisa
 * people.google_email — es solo el mapeo Slack→persona.
 */
import { mutate, query, queryOne } from "../query"
import type { SlackPersonLinkRow } from "../schema"

export type SlackPersonLink = {
  slackUserId: string
  personId: string
  createdBy: string | null
  createdAt: string
}

function toLink(row: SlackPersonLinkRow): SlackPersonLink {
  return {
    slackUserId: row.slack_user_id,
    personId: row.person_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
  }
}

export async function getSlackPersonLink(slackUserId: string): Promise<SlackPersonLink | undefined> {
  const key = slackUserId.trim()
  if (!key) return undefined
  const row = await queryOne<SlackPersonLinkRow>(
    "SELECT * FROM slack_person_links WHERE slack_user_id = ?",
    [key],
  )
  return row ? toLink(row) : undefined
}

/** Crea o reasigna el vínculo manual (upsert por PK). */
export async function upsertSlackPersonLink(
  slackUserId: string,
  personId: string,
  createdBy: string | null,
): Promise<void> {
  const key = slackUserId.trim()
  if (!key) return
  const now = new Date().toISOString()
  await mutate(
    `INSERT INTO slack_person_links (slack_user_id, person_id, created_by, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (slack_user_id) DO UPDATE SET person_id = excluded.person_id, created_by = excluded.created_by, created_at = excluded.created_at`,
    [key, personId, createdBy, now],
  )
}

export async function deleteSlackPersonLink(slackUserId: string): Promise<void> {
  const key = slackUserId.trim()
  if (!key) return
  await mutate("DELETE FROM slack_person_links WHERE slack_user_id = ?", [key])
}

/** Todos los vínculos (para auditoría; ordenados por slack_user_id). */
export async function listSlackPersonLinks(): Promise<SlackPersonLink[]> {
  const rows = await query<SlackPersonLinkRow>(
    "SELECT * FROM slack_person_links ORDER BY slack_user_id ASC",
  )
  return rows.map(toLink)
}
