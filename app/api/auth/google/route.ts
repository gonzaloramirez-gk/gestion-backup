import { cookies } from "next/headers"
import { NextResponse } from "next/server"

import { startOAuthFlow } from "@/lib/services/google-auth"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

const OAUTH_COOKIE_MAX_AGE = 10 * 60 // 10 minutes — the dance must finish fast

/**
 * GET /api/auth/google — OAuth start (design D2).
 *
 * Generates a PKCE S256 verifier/challenge and a random state, persists
 * both in short-lived HttpOnly cookies (state HMAC-signed), and 302s to
 * accounts.google.com with hd pre-filtered to the workspace domain.
 */
export async function GET(): Promise<Response> {
  const flow = startOAuthFlow()
  const cookieStore = await cookies()
  cookieStore.set("oauth_verifier", flow.verifier, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: OAUTH_COOKIE_MAX_AGE,
  })
  cookieStore.set("oauth_state", flow.stateSigned, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: OAUTH_COOKIE_MAX_AGE,
  })
  return NextResponse.redirect(flow.authUrl, 302)
}
