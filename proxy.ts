import { NextResponse, type NextRequest } from "next/server"

import { getAppUrl } from "@/lib/app-url"

/**
 * Proxy gates:
 *
 * - Person area (/mis-tareas): the login page is public; every other
 *   /mis-tareas/* path requires the person_session cookie (Google OAuth).
 *   The real session validity (09:00 ART expiry) is enforced lazily by
 *   getPersonSession() inside the pages/routes — the proxy only checks
 *   cookie presence, like the supervisor session below.
 * - /api/auth/* (Google OAuth dance) passes through — same pattern as
 *   /api/cron/* authenticating via its own secret.
 * - /api/session-status passes through: the Chrome extension authenticates
 *   with Authorization: Bearer and sends no cookies, so a cookie-based
 *   redirect would break the API contract (the route returns 200 JSON).
 * - Supervisor area: unchanged — session cookie or /login.
 */
export function proxy(request: NextRequest) {
  const session = request.cookies.get("session")?.value
  const personSession = request.cookies.get("person_session")?.value
  const pathname = request.nextUrl.pathname
  const isLogin = pathname === "/login"
  // Cron endpoints authenticate via CRON_SECRET header (the route itself
  // returns 401 when it's missing/wrong), not via session cookie.
  const isCron = pathname.startsWith("/api/cron/")
  // Extension endpoint: the Chrome extension authenticates with
  // Authorization: Bearer (no cookies), so the proxy must let it through
  // and let the route decide (it returns 200 JSON, loggedIn true/false).
  const isSessionStatus = pathname === "/api/session-status"
  // Google OAuth endpoints authenticate via PKCE + state cookies.
  const isOAuth = pathname.startsWith("/api/auth/")
  // Person-area API (open tracking): the route re-validates the person
  // session itself and 303s to /mis-tareas/login when expired.
  const isPersonApi = pathname.startsWith("/api/mis-tareas/")
  const isMisTareasLogin = pathname === "/mis-tareas/login"
  const isMisTareas = pathname.startsWith("/mis-tareas")
  // Dev-only tooling (/dev/*): reachable without a session. The pages 404 in
  // production, so this exemption is inert on Vercel.
  const isDevTool = pathname.startsWith("/dev/")

  // Person area: login page public; the rest needs a person session.
  if (isDevTool) {
    return NextResponse.next()
  }
  if (isMisTareasLogin) {
    return NextResponse.next()
  }
  if (isMisTareas || isPersonApi) {
    // Con person_session válida la ruta de persona pasa directo; sin ella,
    // al login de persona. NUNCA cae al gate de supervisores (/login).
    if (!personSession) {
      return NextResponse.redirect(new URL("/mis-tareas/login", getAppUrl() ?? request.url))
    }
    return NextResponse.next()
  }

  if (!session && !isLogin && !isCron && !isOAuth && !isSessionStatus) {
    return NextResponse.redirect(new URL("/login", getAppUrl() ?? request.url))
  }

  if (session && isLogin) {
    return NextResponse.redirect(new URL("/", getAppUrl() ?? request.url))
  }

  return NextResponse.next()
}

export const config = {
  matcher: ["/((?!_next|favicon|sw.js).*)"],
}
