import { after } from "next/server"
import { cookies } from "next/headers"
import { NextResponse, type NextRequest } from "next/server"

import { handleOAuthCallback, OAuthRejectedError, StateMismatchError } from "@/lib/services/google-auth"
import { geolocate } from "@/lib/services/geolocate"
import { updateLocation } from "@/lib/db/repos/login-logs"
import { createPersonSession } from "@/lib/auth"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * GET /api/auth/google/callback — code exchange + verify + session.
 *
 * Pipeline (design D7 — geolocation never blocks the redirect):
 *   state check → 400 on mismatch; delete both OAuth cookies (one-time use)
 *   → server-only code exchange with the PKCE verifier → verifyIdToken
 *   (iss/aud/exp + hd) → match person → persist Google claims → login log
 *   → person_session cookie → after(geolocate) → 303 /mis-tareas.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const searchParams = request.nextUrl.searchParams
  const code = searchParams.get("code")
  const stateParam = searchParams.get("state")
  const errorParam = searchParams.get("error")

  const cookieStore = await cookies()
  const stateCookie = cookieStore.get("oauth_state")?.value ?? null
  const verifier = cookieStore.get("oauth_verifier")?.value ?? null
  // One-time-use cookies: gone on every callback, success or failure.
  cookieStore.delete("oauth_state")
  cookieStore.delete("oauth_verifier")

  if (errorParam || !code || !stateParam || !verifier) {
    return new Response("OAuth request rejected.", { status: 400 })
  }

  const forwarded = request.headers.get("x-forwarded-for")
  const ip = forwarded?.split(",")[0]?.trim() || request.headers.get("x-real-ip")
  const userAgent = request.headers.get("user-agent")

  let result
  try {
    result = await handleOAuthCallback({
      code,
      verifier,
      stateCookie,
      stateParam,
      ip,
      userAgent,
    })
  } catch (error) {
    if (error instanceof StateMismatchError || error instanceof OAuthRejectedError) {
      return new Response("OAuth request rejected.", { status: 400 })
    }
    throw error
  }

  await createPersonSession(result.personId, result.loginAt)

  // Best-effort geolocation AFTER the response: a slow/failing ipinfo call
  // must never block the login redirect (design D7).
  const logId = result.logId
  after(async () => {
    try {
      const location = await geolocate(ip)
      if (location) await updateLocation(logId, location)
    } catch {
      // Best-effort by design — the log row already exists without location.
    }
  })

  return NextResponse.redirect(new URL("/mis-tareas", request.url), 303)
}
