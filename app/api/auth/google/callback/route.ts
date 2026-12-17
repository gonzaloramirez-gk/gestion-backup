import { after } from "next/server"
import { cookies } from "next/headers"
import { NextResponse, type NextRequest } from "next/server"

import { handleOAuthCallback, OAuthRejectedError, StateMismatchError } from "@/lib/services/google-auth"
import { normalizeIp } from "@/lib/ip"
import { refreshMeetingsForPerson } from "@/lib/services/google-meetings"
import { detectIpIntel, detectLocationChange, detectLoginSignals } from "@/lib/services/notifications"
import { geolocate } from "@/lib/services/geolocate"
import { lookupIpIntel } from "@/lib/services/ip-intel"
import { updateIpIntel, updateLocation } from "@/lib/db/repos/login-logs-switch"
import { createPersonSession, createSessionToken, PERSON_SESSION_COOKIE, SESSION_COOKIE_NAME } from "@/lib/auth"
import { processEmployeeLogin } from "@/lib/services/employee-late-warnings"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"
/**
 * La verificación de IP corre en `after()` (`waitUntil`) y hace una llamada a
 * IPLogs que puede tardar ~11s por sus sondeos activos. Sin presupuesto
 * explícito, la plataforma puede matar la función antes de que la intel se
 * persista y el login quedaría sin clasificar en silencio (bug 2026-10-16).
 * El redirect no espera: esto solo le da aire al trabajo de fondo.
 */
export const maxDuration = 60

/**
 * GET /api/auth/google/callback — code exchange + verify + session.
 *
 * Pipeline (design D7 — geolocation never blocks the redirect):
 *   state check → 400 on mismatch; delete both OAuth cookies (one-time use)
 *   → server-only code exchange with the PKCE verifier → verifyIdToken
 *   (iss/aud/exp + hd) → match person → persist Google claims → login log
 *   → person_session cookie → after(geolocate) → 303 /mis-tareas.
 *
 * Cookie robustness: the person_session cookie is set DIRECTLY on the
 * redirect response (NextResponse.cookies.set) instead of relying on the
 * cookies() store propagating into a manually-built NextResponse.redirect —
 * the store can be dropped in that path, which silently logs the user out
 * right after a successful login (redirect to /login instead of /mis-tareas).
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
  const ip = normalizeIp(forwarded?.split(",")[0]?.trim() || request.headers.get("x-real-ip"))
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

  // Staff (supervisor/PM): la sesión del tracker va en el cookie `session` y
  // el landing depende del rol. No hay persona ni login_log, así que no se
  // corren los efectos person-scoped (IP intel, tardanzas, Calendar).
  if (result.staff) {
    const target = result.staff.role === "pm" ? "/pm" : "/"
    const staffResponse = NextResponse.redirect(new URL(target, request.url), 303)
    staffResponse.cookies.set(SESSION_COOKIE_NAME, createSessionToken(result.staff.userId), {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60 * 24 * 7,
    })
    // Un login de staff invalida una sesión de empleado previa.
    staffResponse.cookies.delete(PERSON_SESSION_COOKIE)
    return staffResponse
  }

  const session = await createPersonSession(result.personId, result.loginAt)

  // Best-effort AFTER the response: una sola pasada de inteligencia de IP
  // (S1–S8). IPinfo (país/ASN/org + location), ipwho.is (segundo proveedor de
  // geolocalización, EN PARALELO) e IPLogs (VPN/proxy) comparten el cache por
  // IP de `ip-intel`, así que pedir la intel y después `geolocate` NO duplica
  // la llamada a ningún proveedor. Un fallo de cualquiera de los tres jamás
  // bloquea ni rompe el login (design D7).
  const logId = result.logId
  // Independent employee policy: third qualifying first login of the week only.
  after(() => processEmployeeLogin(logId))
  after(async () => {
    try {
      const intel = await lookupIpIntel(ip, userAgent)
      if (intel) {
        await updateIpIntel(logId, intel)
        // Badge/notificación solo cuando hay algo raro que contar; el registro
        // en login_logs se hace siempre que haya intel (S4/S9/S11).
        await detectIpIntel({
          logId,
          personId: result.personId,
          email: result.email,
          intel,
        })
      }
      // Segunda pasada: si la location se resuelve, se detecta location-change
      // contra las 4 previas. Sale del cache cuando la intel ya la pidió.
      const location = await geolocate(ip)
      if (location) {
        await updateLocation(logId, location)
        await detectLocationChange({ logId, personId: result.personId, location })
      }
    } catch {
      // Best-effort by design — the log row already exists without location.
    }
  })

  // Fire-and-forget: detectores de señales de login (late-login, unmatched,
  // ip-change). Gated por NOTIFICATIONS_ENABLED; un fallo de detección JAMÁS
  // bloquea el login (after() + try/catch).
  after(async () => {
    try {
      await detectLoginSignals({
        logId: result.logId,
        personId: result.personId,
        email: result.email,
        matched: result.matched,
        matchMethod: result.matchMethod,
        loginAt: result.loginAt,
        ip,
      })
    } catch {
      // Fire-and-forget by design.
    }
  })

  // Fire-and-forget: refresca las reuniones de Calendar de la persona que
  // acaba de entrar (si tiene calendario vinculado). Best-effort: un fallo de
  // Google o token revocado JAMÁS bloquea el login.
  after(async () => {
    try {
      if (result.personId) await refreshMeetingsForPerson(result.personId)
    } catch {
      // Fire-and-forget by design.
    }
  })

  // Set the session cookie ON the redirect response — guaranteed delivery.
  const response = NextResponse.redirect(new URL("/mis-tareas", request.url), 303)
  response.cookies.set(PERSON_SESSION_COOKIE, session.token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 7, // 7 days; real expiry is the midnight ART check (sesión diaria)
  })
  return response
}
