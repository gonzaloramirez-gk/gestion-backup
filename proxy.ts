import { NextResponse, type NextRequest } from "next/server"

import { getAppUrl } from "@/lib/app-url"

/**
 * Proxy gates:
 *
 * - Dispositivos: teléfonos y tablets están BLOQUEADOS solo en el área de
 *   persona (/mis-tareas, spec 2026-09: Mis tareas es desktop-only). Un
 *   request con User-Agent móvil/tablet (o el Client Hint
 *   sec-ch-ua-mobile) a /mis-tareas/* se redirige a
 *   /dispositivo-no-soportado. El login de supervisores y TODOS los
 *   dashboards (supervisor y PM) SÍ abren desde el celu (decisión 2026-09).
 *   Límite honesto: iPadOS en modo escritorio se presenta como Mac y no es
 *   detectable desde el server.
 *
 * - Person area (/mis-tareas): the login page is public; every other
 *   /mis-tareas/* path requires the person_session cookie (Google OAuth).
 *   The real session validity (midnight ART expiry — sesión diaria) is
 *   enforced lazily by getPersonSession() inside the pages/routes — the
 *   proxy only checks cookie presence, like the supervisor session below.
 * - /api/auth/* (Google OAuth dance) passes through — same pattern as
 *   /api/cron/* authenticating via its own secret.
 * - /api/session-status passes through: the Chrome extension authenticates
 *   with Authorization: Bearer and sends no cookies, so a cookie-based
 *   redirect would break the API contract (the route returns 200 JSON).
 * - POST /api/ingest/sheets passes through: Apps Script pushes with a
 *   shared secret header (no cookies), so a cookie-based 307 to /login
 *   would break the API contract (UrlFetchApp follows it and gets the
 *   HTML login page with 200). The route itself returns 401/403 JSON.
 * - /api/analytics/* (solo lectura) y /api/feedback (server-to-server)
 *   pasan sin cookie: autentican con token propio (Bearer / x-api-token) y
 *   responden JSON (401/200) — el redirect por cookie rompería el contrato
 *   (incidente 2026-10-14: el token nunca llegaba al handler).
 * - GET /api/public/captcha (dashboard externo) pasa sin cookie: secreto
 *   compartido en `CAPTCHA_PUBLIC_SECRET`, responde 401/403 JSON.
 * - Supervisor area: unchanged — session cookie or /login.
 */

/**
 * Móvil o tablet según User-Agent + Client Hints de Chromium. Cubre iPhone,
 * Android (teléfonos y las tablets que declaran "Android"/"Tablet"), iPad
 * clásico, Kindle/Silk y Opera Mini. sec-ch-ua-mobile lo mandan los Chromium
 * modernos (incluido Chrome de Android/iOS).
 */
export function isMobileOrTabletDevice(userAgent: string, secChUaMobile: string | null): boolean {
  if (secChUaMobile === "?1") return true
  return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile|Tablet|Silk|Kindle|PlayBook|BB10/i.test(userAgent)
}

function isMobileOrTablet(request: NextRequest): boolean {
  return isMobileOrTabletDevice(request.headers.get("user-agent") ?? "", request.headers.get("sec-ch-ua-mobile"))
}

export function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname

  // Sheets ingest (Apps Script push): server-to-server POST with
  // `x-ingest-secret` (no cookies). Must never redirect (307 to /login
  // or to /dispositivo-no-soportado) — the route answers 401/403/200
  // JSON itself. Other methods on this path keep the normal gates.
  if (request.method === "POST" && pathname === "/api/ingest/sheets") {
    return NextResponse.next()
  }

  // Página del bloqueo: pública y exenta del propio bloqueo (sin loop).
  if (pathname === "/dispositivo-no-soportado") {
    return NextResponse.next()
  }

  // TEMP / DEV: preview sin auth de KelRun para comparar gráficos.
  // Borrar junto con app/kelrun-preview cuando ya no haga falta.
  if (pathname === "/kelrun-preview" && process.env.NODE_ENV !== "production") {
    return NextResponse.next()
  }
  // Solo /mis-tareas sigue bloqueado en teléfono/tablet (Mis tareas es
  // desktop-only). El resto (login, OAuth, dashboards de supervisor y PM)
  // pasa el gate de dispositivos y sigue con el gate de sesión normal.
  if (pathname.startsWith("/mis-tareas") && isMobileOrTablet(request)) {
    return NextResponse.redirect(new URL("/dispositivo-no-soportado", getAppUrl() ?? request.url))
  }

  const session = request.cookies.get("session")?.value
  const personSession = request.cookies.get("person_session")?.value
  const isLogin = pathname === "/login"
  const isRoot = pathname === "/"
  // Cron endpoints authenticate via CRON_SECRET header (the route itself
  // returns 401 when it's missing/wrong), not via session cookie.
  const isCron = pathname.startsWith("/api/cron/")
  // Platform sync endpoint: mismo contrato que /api/cron/* (x-cron-secret,
  // sin cookies). Sin esta excepción el proxy lo manda a /login y pg_net
  // recibe el HTML del login con 200 — el sync nunca corre.
  const isPlatformSync = pathname === "/api/sync/platform"
  // Extension endpoint: the Chrome extension authenticates with
  // Authorization: Bearer (no cookies), so the proxy must let it through
  // and let the route decide (it returns 200 JSON, loggedIn true/false).
  const isSessionStatus = pathname === "/api/session-status"
  // Google OAuth endpoints authenticate via PKCE + state cookies.
  const isOAuth = pathname.startsWith("/api/auth/")
  // Analytics API (solo lectura): token Bearer de la casa, sin cookies.
  const isAnalyticsApi = pathname.startsWith("/api/analytics/")
  // Feedback externo (server-to-server): token del supervisor, sin cookies.
  const isFeedbackApi = pathname === "/api/feedback"
  // Dashboard público de captcha (solo lectura): secreto compartido, sin
  // cookies. El handler responde 401/403 JSON; un 307 a /login rompería el
  // contrato del consumidor externo.
  const isPublicCaptchaApi = pathname === "/api/public/captcha"
  // Person-area API (open tracking): the route re-validates the person
  // session itself and 303s to /mis-tareas/login when expired.
  const isPersonApi = pathname.startsWith("/api/mis-tareas/")
  // Wordle API: la usan DOS sesiones distintas (persona empleado y supervisor
  // desde /wordle). El proxy solo exige que haya alguna; el handler resuelve
  // la autorizacion real (flag de solo-supervisores incluida).
  const isWordleApi = pathname.startsWith("/api/wordle/")
  const isMisTareasLogin = pathname === "/mis-tareas/login"
  const isMisTareas = pathname.startsWith("/mis-tareas")
  // KelRun: accesible tanto con person_session (empleado) como con session
  // interna (supervisor/PM), igual que Wordle.
  const isKelrun = pathname === "/mis-tareas/kelrun"
  // Person area: login page public; the rest needs a person session.
  if (isMisTareasLogin) {
    return NextResponse.next()
  }
  if (isWordleApi) {
    if (personSession || session) return NextResponse.next()
    return NextResponse.redirect(new URL("/login", getAppUrl() ?? request.url))
  }
  if (isKelrun) {
    if (personSession || session) return NextResponse.next()
    return NextResponse.redirect(new URL("/mis-tareas/login", getAppUrl() ?? request.url))
  }
  if (isMisTareas || isPersonApi) {
    // Con person_session válida la ruta de persona pasa directo; sin ella,
    // al login de persona. NUNCA cae al gate de supervisores (/login).
    if (!personSession) {
      return NextResponse.redirect(new URL("/mis-tareas/login", getAppUrl() ?? request.url))
    }
    return NextResponse.next()
  }

  // Landing por rol (2026-11-26): un empleado con person_session que entra a
  // "/" va a /mis-tareas; un staff (session) sigue al panel. /login con
  // person_session también lo manda a sus tareas.
  if (!session && personSession && (isRoot || isLogin)) {
    return NextResponse.redirect(new URL("/mis-tareas", getAppUrl() ?? request.url))
  }

  if (
    !session &&
    !isLogin &&
    !isCron &&
    !isPlatformSync &&
    !isOAuth &&
    !isSessionStatus &&
    !isAnalyticsApi &&
    !isFeedbackApi &&
    !isPublicCaptchaApi
  ) {
    return NextResponse.redirect(new URL("/login", getAppUrl() ?? request.url))
  }

  if (session && isLogin) {
    return NextResponse.redirect(new URL("/", getAppUrl() ?? request.url))
  }

  return NextResponse.next()
}

export const config = {
  // Estáticos fuera del proxy (cada vista = 2 invocations si pasan por acá):
  // png/svg/ico/webmanifest + android-chrome-*/apple-touch-icon*. Las API
  // (sync-status, notifications, etc.) SIGUEN pasando por el proxy (auth).
  matcher: ["/((?!_next|favicon|sw.js|.*\\.png$|.*\\.svg$|.*\\.ico$|.*\\.webmanifest$|android-chrome-|apple-touch-icon).*)"],
}
