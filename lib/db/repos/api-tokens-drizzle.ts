/**
 * API tokens repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/api-tokens.ts: external feedback
 * credentials, one per supervisor. The clear token never reaches this layer:
 * callers persist only its sha256 hex (`token_hash`). Revocation is a
 * timestamp, never a delete. The libsql functions stay the live path — nothing
 * here is called by production code yet (see lib/db/driver.ts).
 */
import { randomUUID } from "node:crypto";

import { and, eq, isNull, or } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { apiFeedbackRequests, apiTokens } from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import type { ApiToken } from "./api-tokens";

export type { ApiToken } from "./api-tokens";

type ApiTokenRow = typeof apiTokens.$inferSelect;

function toApiToken(row: ApiTokenRow): ApiToken {
  return normalizeRowTimestamps({
    id: row.id,
    userId: row.userId,
    tokenHash: row.tokenHash,
    label: row.label,
    createdAt: row.createdAt,
    revokedAt: row.revokedAt,
  });
}

export async function insertApiTokenDrizzle(input: {
  userId: string;
  tokenHash: string;
  label?: string | null;
}): Promise<ApiToken> {
  const db = getDrizzleDb();
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  await db.insert(apiTokens).values({
    id,
    userId: input.userId,
    tokenHash: input.tokenHash,
    label: input.label ?? null,
    createdAt,
    revokedAt: null,
  });
  const rows = await db.select().from(apiTokens).where(eq(apiTokens.id, id));
  const row = rows[0];
  if (!row) throw new Error(`API token ${id} could not be read after insert.`);
  return toApiToken(row);
}

/** Active (non-revoked) token whose sha256 hex matches — the auth lookup. */
export async function findActiveApiTokenByHashDrizzle(
  hash: string,
): Promise<ApiToken | undefined> {
  const rows = await getDrizzleDb()
    .select()
    .from(apiTokens)
    .where(and(eq(apiTokens.tokenHash, hash), isNull(apiTokens.revokedAt)))
    .limit(1);
  const row = rows[0];
  return row ? toApiToken(row) : undefined;
}

/**
 * Revokes a token by its `id` OR its `token_hash` (whichever matches first).
 * Idempotent: an already-revoked token reports `false`.
 */
export async function revokeApiTokenDrizzle(idOrHash: string): Promise<boolean> {
  const revoked = await getDrizzleDb()
    .update(apiTokens)
    .set({ revokedAt: new Date().toISOString() })
    .where(
      and(
        or(
          eq(apiTokens.id, idOrHash),
          eq(apiTokens.tokenHash, idOrHash),
        ),
        isNull(apiTokens.revokedAt),
      ),
    )
    .returning({ id: apiTokens.id });
  return revoked.length > 0;
}

export async function listApiTokensByUserDrizzle(userId: string): Promise<ApiToken[]> {
  const rows = await getDrizzleDb()
    .select()
    .from(apiTokens)
    .where(eq(apiTokens.userId, userId));
  return rows
    .map(toApiToken)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
}

// ---------------------------------------------------------------------------
// Idempotencia del endpoint de feedback
// ---------------------------------------------------------------------------

/** Previous record for a (tenant, idempotency key) replay, if any. */
export async function getApiFeedbackRequestDrizzle(
  userId: string,
  idempotencyKey: string,
): Promise<{ recordId: string } | undefined> {
  const rows = await getDrizzleDb()
    .select({ recordId: apiFeedbackRequests.recordId })
    .from(apiFeedbackRequests)
    .where(
      and(
        eq(apiFeedbackRequests.userId, userId),
        eq(apiFeedbackRequests.idempotencyKey, idempotencyKey),
      ),
    )
    .limit(1);
  const row = rows[0];
  return row ? { recordId: row.recordId } : undefined;
}

/**
 * Records the outcome of a feedback request. `ON CONFLICT DO NOTHING` keeps
 * concurrent replays race-free: the first insert wins, later ones are no-ops.
 */
export async function insertApiFeedbackRequestDrizzle(input: {
  userId: string;
  idempotencyKey: string;
  recordId: string;
}): Promise<void> {
  await getDrizzleDb()
    .insert(apiFeedbackRequests)
    .values({
      id: randomUUID(),
      userId: input.userId,
      idempotencyKey: input.idempotencyKey,
      recordId: input.recordId,
      createdAt: new Date().toISOString(),
    })
    .onConflictDoNothing({
      target: [apiFeedbackRequests.userId, apiFeedbackRequests.idempotencyKey],
    });
}
