/**
 * API token use cases — external supervisor credentials for POST /api/feedback.
 *
 * The clear token is generated and returned EXACTLY once (script time); only
 * its sha256 hex is persisted. Auth is fail-closed: no header, an unknown
 * token or a revoked one all resolve to `null` (the route answers 401).
 */
import { createHash, randomBytes } from "node:crypto"

import {
  findActiveApiTokenByHash,
  insertApiToken,
} from "@/lib/db/repos/api-tokens-switch"
import { getUserByUsername } from "@/lib/db/repos/users-switch"

/** 32 random bytes, base64url — URL/header safe, ~256 bits of entropy. */
export function generateApiToken(): string {
  return randomBytes(32).toString("base64url")
}

/** sha256 hex of the clear token — the only form ever persisted. */
export function hashApiToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex")
}

export type CreatedApiToken = {
  /** Clear token — shown once, never stored or logged. */
  token: string
  userId: string
  label: string | null
}

/**
 * Creates a token for an existing username. Throws a clear error when the
 * username is unknown (the CLI surfaces it verbatim).
 */
export async function createApiTokenForUsername(
  username: string,
  label?: string,
): Promise<CreatedApiToken> {
  const user = await getUserByUsername(username)
  if (!user) throw new Error(`Usuario desconocido: ${username}.`)
  const token = generateApiToken()
  const savedLabel = label ?? null
  await insertApiToken({ userId: user.id, tokenHash: hashApiToken(token), label: savedLabel })
  return { token, userId: user.id, label: savedLabel }
}

/**
 * Resolves the tenant (`userId`) from the request credentials, accepting
 * `Authorization: Bearer <token>` or `x-api-token: <token>`. Fail-closed:
 * missing, unknown or revoked credentials return `null`.
 */
export async function authenticateApiToken(request: Request): Promise<{ userId: string } | null> {
  const bearer = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim()
  const raw = bearer || request.headers.get("x-api-token")?.trim() || ""
  if (!raw) return null
  const found = await findActiveApiTokenByHash(hashApiToken(raw))
  if (!found) return null
  return { userId: found.userId }
}
