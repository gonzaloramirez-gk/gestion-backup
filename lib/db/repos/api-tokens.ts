/**
 * API tokens repository — external feedback credentials, one per supervisor.
 * The clear token never reaches this layer: callers persist only its sha256
 * hex (`token_hash`). Revocation is a timestamp, never a delete.
 */
import { randomUUID } from "node:crypto"

import { mutate, query, queryOne } from "../query"
import type { ApiTokenRow } from "../schema"

/** Token as stored — never carries the clear secret. */
export type ApiToken = {
  id: string
  userId: string
  tokenHash: string
  label: string | null
  createdAt: string
  /** NULL = active; ISO timestamp = revoked. */
  revokedAt: string | null
}

function toApiToken(row: ApiTokenRow): ApiToken {
  return {
    id: row.id,
    userId: row.user_id,
    tokenHash: row.token_hash,
    label: row.label,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
  }
}

export async function insertApiToken(input: {
  userId: string
  tokenHash: string
  label?: string | null
}): Promise<ApiToken> {
  const id = randomUUID()
  const createdAt = new Date().toISOString()
  await mutate(
    `INSERT INTO api_tokens (id, user_id, token_hash, label, created_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, NULL)`,
    [id, input.userId, input.tokenHash, input.label ?? null, createdAt],
  )
  const row = await queryOne<ApiTokenRow>("SELECT * FROM api_tokens WHERE id = ?", [id])
  if (!row) throw new Error(`API token ${id} could not be read after insert.`)
  return toApiToken(row)
}

/** Active (non-revoked) token whose sha256 hex matches — the auth lookup. */
export async function findActiveApiTokenByHash(hash: string): Promise<ApiToken | undefined> {
  const row = await queryOne<ApiTokenRow>(
    "SELECT * FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL",
    [hash],
  )
  return row ? toApiToken(row) : undefined
}

/**
 * Revokes a token by its `id` OR its `token_hash` (whichever matches first).
 * Idempotent: an already-revoked token reports `false`.
 */
export async function revokeApiToken(idOrHash: string): Promise<boolean> {
  const changes = await mutate(
    `UPDATE api_tokens SET revoked_at = ?
     WHERE (id = ? OR token_hash = ?) AND revoked_at IS NULL`,
    [new Date().toISOString(), idOrHash, idOrHash],
  )
  return changes > 0
}

export async function listApiTokensByUser(userId: string): Promise<ApiToken[]> {
  const rows = await query<ApiTokenRow>(
    "SELECT * FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC, id DESC",
    [userId],
  )
  return rows.map(toApiToken)
}

// ---------------------------------------------------------------------------
// Idempotencia del endpoint de feedback
// ---------------------------------------------------------------------------

/** Previous record for a (tenant, idempotency key) replay, if any. */
export async function getApiFeedbackRequest(
  userId: string,
  idempotencyKey: string,
): Promise<{ recordId: string } | undefined> {
  const row = await queryOne<{ record_id: string }>(
    "SELECT record_id FROM api_feedback_requests WHERE user_id = ? AND idempotency_key = ?",
    [userId, idempotencyKey],
  )
  return row ? { recordId: row.record_id } : undefined
}

/**
 * Records the outcome of a feedback request. `ON CONFLICT DO NOTHING` keeps
 * concurrent replays race-free: the first insert wins, later ones are no-ops.
 */
export async function insertApiFeedbackRequest(input: {
  userId: string
  idempotencyKey: string
  recordId: string
}): Promise<void> {
  await mutate(
    `INSERT INTO api_feedback_requests (id, user_id, idempotency_key, record_id, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (user_id, idempotency_key) DO NOTHING`,
    [randomUUID(), input.userId, input.idempotencyKey, input.recordId, new Date().toISOString()],
  )
}
