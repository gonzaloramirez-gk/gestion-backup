import { NextResponse, type NextRequest } from "next/server"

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
  // Google OAuth endpoints authenticate via PKCE + state cookies.
  const isOAuth = pathname.startsWith("/api/auth/")
  // Person-area API (open tracking): the route re-validates the person
  // session itself and 303s to /mis-tareas/login when expired.
  const isPersonApi = pathname.startsWith("/api/mis-tareas/")
  const isMisTareasLogin = pathname === "/mis-tareas/login"
  const isMisTareas = pathname.startsWith("/mis-tareas")

  // Person area: login page public; the rest needs a person session.
  if (isMisTareasLogin) {
    return NextResponse.next()
  }
  if (isMisTareas || isPersonApi) {
    // Con person_session válida la ruta de persona pasa directo; sin ella,
    // al login de persona. NUNCA cae al gate de supervisores (/login).
    if (!personSession) {
      return NextResponse.redirect(new URL("/mis-tareas/login", request.url))
    }
    return NextResponse.next()
  }

  if (!session && !isLogin && !isCron && !isOAuth) {
    return NextResponse.redirect(new URL("/login", request.url))
  }

  if (session && isLogin) {
    return NextResponse.redirect(new URL("/", request.url))
  }

  return NextResponse.next()
}

export const config = {
  matcher: ["/((?!_next|favicon|sw.js).*)"],
}
