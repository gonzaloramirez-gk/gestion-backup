/**
 * Session helpers — cookie management. Depends on Next.js server-only
 * APIs (cookies()), so this module is NOT imported by the DB connection layer.
 */

import { createHmac, timingSafeEqual } from "node:crypto"
import { cookies } from "next/headers"

import { isBeforeTodayArt } from "@/lib/domain/date"

export { hashPassword, verifyPassword } from "./auth-password"

// ---------------------------------------------------------------------------
// Session cookie (HMAC-signed, HttpOnly)
// ---------------------------------------------------------------------------

const SESSION_COOKIE = "session"
export const PERSON_SESSION_COOKIE = "person_session"

/**
 * Cookie/token de la sesión de STAFF (supervisor/PM). El callback de Google
 * arma la respuesta de redirect a mano, así que necesita el token y el nombre
 * para setearlos en la respuesta (el store de cookies() puede perderse en ese
 * camino — mismo bug que documenta el callback de person_session).
 */
export const SESSION_COOKIE_NAME = SESSION_COOKIE
export function createSessionToken(userId: string): string {
  return sign(userId)
}

/**
 * A hardcoded fallback secret would let anyone forge session cookies for any
 * user — including the cross-tenant PM account — so production fails fast
 * instead of silently trusting a public key. Lazy on purpose: `next build`
 * also runs with NODE_ENV=production, and building must not require env vars
 * that only the deployed runtime needs.
 */
function getSessionSecret(): string {
  if (process.env.NODE_ENV === "production" && !process.env.SESSION_SECRET) {
    throw new Error("SESSION_SECRET must be set in production.")
  }
  return process.env.SESSION_SECRET || "tracker-dev-secret-change-in-production"
}

/**
 * HMAC-SHA256 sign a payload ("payload.signature"). Exported so the OAuth
 * service can sign the state cookie with the same secret (design D2).
 */
export function sign(payload: string): string {
  const hmac = createHmac("sha256", getSessionSecret())
  hmac.update(payload)
  return `${payload}.${hmac.digest("hex")}`
}

/**
 * Verify an HMAC signature and return the payload, or null when malformed
 * or tampered. timingSafeEqual throws on length mismatch, so reject
 * malformed cookies instead of 500-ing every request.
 */
export function verify(token: string): string | null {
  const lastDot = token.lastIndexOf(".")
  if (lastDot === -1) return null
  const payload = token.slice(0, lastDot)
  const expected = sign(payload)
  if (token.length !== expected.length) return null
  return timingSafeEqual(Buffer.from(token), Buffer.from(expected)) ? payload : null
}

/** Constant-time string comparison (state CSRF check, design D2). */
export function safeEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a)
  const bBuf = Buffer.from(b)
  if (aBuf.length !== bBuf.length) return false
  return timingSafeEqual(aBuf, bBuf)
}

/** Store a signed session cookie for the given user id. */
export async function createSession(userId: string): Promise<void> {
  const cookieStore = await cookies()
  cookieStore.set(SESSION_COOKIE, sign(userId), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 7, // 7 days
  })
}

/** Remove the session cookie (sign-out). */
export async function destroySession(): Promise<void> {
  const cookieStore = await cookies()
  cookieStore.set(SESSION_COOKIE, "", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  })
}

/**
 * Returns the authenticated user id, or null if no valid session exists.
 * Call this at the start of every server action and page that needs auth.
 */
export async function getCurrentUserId(): Promise<string | null> {
  const cookieStore = await cookies()
  const token = cookieStore.get(SESSION_COOKIE)?.value
  if (!token) return null
  return verify(token)
}

// ---------------------------------------------------------------------------
// Person session (Google OAuth — /mis-tareas). Cookie carries
// {personId, loginAt}; the real expiry is the lazy daily midnight ART check
// (sesión diaria — everyone re-logs via Google every morning), not the
// cookie maxAge.
// ---------------------------------------------------------------------------

export type PersonSessionPayload = {
  /** null = logged-in person not yet matched to a people row (empty state). */
  personId: string | null
  loginAt: string
}

/**
 * Build the signed person session token. The caller decides HOW to deliver
 * it: the OAuth callback sets it directly on the redirect response
 * (NextResponse.cookies.set — guaranteed delivery), other callers (logout,
 * expiry) use the cookies() store instead.
 */
export async function createPersonSessionToken(
  personId: string | null,
  loginAt: string = new Date().toISOString(),
): Promise<string> {
  const payload = JSON.stringify({ personId, loginAt } satisfies PersonSessionPayload)
  return sign(payload)
}

/** Store a signed person session cookie for the given person (or unknown). */
export async function createPersonSession(
  personId: string | null,
  loginAt: string = new Date().toISOString(),
): Promise<{ token: string }> {
  const token = await createPersonSessionToken(personId, loginAt)
  const cookieStore = await cookies()
  cookieStore.set(PERSON_SESSION_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 7, // 7 days; real expiry is the midnight ART check
  })
  return { token }
}

/** Remove the person session cookie (sign-out / expired). */
export async function destroyPersonSession(): Promise<void> {
  const cookieStore = await cookies()
  cookieStore.set(PERSON_SESSION_COOKIE, "", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  })
}

/**
 * Parse and lazily validate the person session cookie.
 *
 * Returns null when: missing, bad signature, malformed JSON, or loginAt
 * before today 00:00 ART (yesterday's session is dead — the morning visit
 * must go through Google OAuth again). Legacy cookies without loginAt count
 * as expired → safe re-login.
 *
 * NOTE: this is a READ-ONLY validator — it never destroys the cookie.
 * Modifying cookies is only allowed in Server Actions / Route Handlers
 * (Next.js constraint), and this runs inside Server Components (layout,
 * pages). The expired cookie is overwritten by the next successful login.
 */
export async function getPersonSession(): Promise<PersonSessionPayload | null> {
  const cookieStore = await cookies()
  const token = cookieStore.get(PERSON_SESSION_COOKIE)?.value
  if (!token) return null
  const payload = verify(token)
  if (!payload) return null
  try {
    const parsed = JSON.parse(payload) as PersonSessionPayload
    if (typeof parsed.personId !== "string" && parsed.personId !== null) return null
    if (typeof parsed.loginAt !== "string" || isBeforeTodayArt(parsed.loginAt)) return null
    return parsed
  } catch {
    return null
  }
}

/**
 * Person id of the current person session, or null when there is no valid
 * session (expired sessions yield null — callers redirect to
 * /mis-tareas/login). NOTE: an UNKNOWN person (unmatched Google account)
 * also yields null — pages that must render the empty state use
 * getPersonSession() instead and check `personId` explicitly.
 */
export async function getCurrentPersonId(): Promise<string | null> {
  const session = await getPersonSession()
  return session?.personId ?? null
}
