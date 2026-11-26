/**
 * Google OAuth service — PKCE + state CSRF + server-only code exchange.
 *
 * Follows Google best practices:
 * - S256 PKCE: verifier lives in an HttpOnly cookie, never in the URL.
 * - State CSRF: random state, HMAC-signed into an HttpOnly cookie; the
 *   callback compares it constant-time and refuses the exchange on mismatch.
 * - The code is exchanged ONLY server-side (OAuth2Client.getToken), never
 *   in the browser.
 * - verifyIdToken checks signature, iss, aud and exp via google-auth-library
 *   and the hosted-domain rule post-verify (design D4): payload.hd AND the
 *   email suffix must match GOOGLE_HOSTED_DOMAIN.
 *
 * Testability seam (design D3): handleOAuthCallback accepts injected
 * `exchange`/`verifyToken` deps (default = real implementations), so tests
 * run 100% offline with a fake verifier.
 */
import { createHash, randomBytes } from "node:crypto"
import { CodeChallengeMethod, OAuth2Client } from "google-auth-library"

import { safeEqual, sign, verify } from "@/lib/auth"
import { normalizePersonName } from "@/lib/domain/person"
import { getDbDriver } from "@/lib/db/driver"
import { getPersonByCanonical, getPersonByEmail, setGoogleRefreshToken, upsertGoogleClaims } from "@/lib/db/repos/people-switch"
import { insertLog } from "@/lib/db/repos/login-logs-switch"
import { getUserByUsername } from "@/lib/db/repos/users-switch"

// ---------------------------------------------------------------------------
// Configuration (production fails fast, mirroring getSessionSecret)
// ---------------------------------------------------------------------------

export function getGoogleConfig(): {
  clientId: string
  clientSecret: string
  redirectUri: string
  hostedDomain: string
} {
  const clientId = process.env.GOOGLE_CLIENT_ID
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET
  const redirectUri = process.env.GOOGLE_REDIRECT_URI
  if (process.env.NODE_ENV === "production" && (!clientId || !clientSecret || !redirectUri)) {
    throw new Error("GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REDIRECT_URI must be set in production.")
  }
  return {
    clientId: clientId || "tracker-dev-client-id",
    clientSecret: clientSecret || "tracker-dev-client-secret",
    redirectUri: redirectUri || "http://localhost:3000/api/auth/google/callback",
    hostedDomain: process.env.GOOGLE_HOSTED_DOMAIN || "grupokelsoft.com",
  }
}

function getOAuthClient(): OAuth2Client {
  const { clientId, clientSecret, redirectUri } = getGoogleConfig()
  return new OAuth2Client({ clientId, clientSecret, redirectUri })
}

// ---------------------------------------------------------------------------
// PKCE + state (design D2)
// ---------------------------------------------------------------------------

function base64Url(bytes: Buffer): string {
  return bytes.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

export type OAuthFlow = {
  /** PKCE verifier — stored in the HttpOnly oauth_verifier cookie. */
  verifier: string
  /** Raw random state — goes in the ?state= URL param. */
  state: string
  /** HMAC-signed state — stored in the HttpOnly oauth_state cookie. */
  stateSigned: string
  /** accounts.google.com URL with PKCE + hd pre-filter. */
  authUrl: string
}

/** Start the OAuth dance: PKCE S256 verifier/challenge + signed state. */
export function startOAuthFlow(): OAuthFlow {
  const { hostedDomain } = getGoogleConfig()
  const verifier = base64Url(randomBytes(32))
  const challenge = base64Url(createHash("sha256").update(verifier).digest())
  const state = base64Url(randomBytes(16))
  const stateSigned = sign(state)

  const authUrl = getOAuthClient().generateAuthUrl({
    // offline: necesario para recibir el refresh_token (Fase 1
    // google-calendar-meetings) y poder leer el calendario sin re-login.
    access_type: "offline",
    scope: ["openid", "email", "profile", "https://www.googleapis.com/auth/calendar.events.readonly"],
    state,
    redirect_uri: getGoogleConfig().redirectUri,
    code_challenge_method: CodeChallengeMethod.S256,
    code_challenge: challenge,
    // Preference, not security — D4 enforces hd server-side after verify.
    hd: hostedDomain,
  })

  return { verifier, state, stateSigned, authUrl }
}

// ---------------------------------------------------------------------------
// Token exchange + verification
// ---------------------------------------------------------------------------

/** Claims normalized to the fields the app persists. */
export type GoogleClaims = {
  sub: string
  email: string | null
  emailVerified: boolean | null
  name: string | null
  givenName: string | null
  familyName: string | null
  picture: string | null
  hd: string | null
  locale: string | null
}

export type TokenVerifier = (idToken: string) => Promise<GoogleClaims>
export type TokenExchanger = (code: string, verifier: string) => Promise<{ idToken: string; refreshToken: string | null }>

/**
 * Server-only code exchange with the PKCE verifier. Returns the id_token
 * (and the refresh_token when Google issued one — only the first time the
 * calendar scope is granted) from Google's token endpoint.
 */
export async function exchangeGoogleCode(code: string, verifier: string): Promise<{ idToken: string; refreshToken: string | null }> {
  const { tokens } = await getOAuthClient().getToken({ code, codeVerifier: verifier })
  if (!tokens.id_token) {
    throw new OAuthRejectedError("Google did not return an id_token.")
  }
  return { idToken: tokens.id_token, refreshToken: tokens.refresh_token ?? null }
}

/**
 * Verify a Google id_token: signature, iss=accounts.google.com, aud=client
 * id and exp are enforced by verifyIdToken; the hosted-domain rule is
 * applied here (design D4). Throws OAuthRejectedError when the domain is
 * not allowed.
 */
export async function verifyGoogleIdToken(idToken: string): Promise<GoogleClaims> {
  const { clientId, hostedDomain } = getGoogleConfig()
  const ticket = await getOAuthClient().verifyIdToken({ idToken, audience: clientId })
  const payload = ticket.getPayload()
  if (!payload) throw new OAuthRejectedError("Token payload missing.")

  const claims: GoogleClaims = {
    sub: payload.sub,
    email: payload.email ?? null,
    emailVerified: payload.email_verified ?? null,
    name: payload.name ?? null,
    givenName: payload.given_name ?? null,
    familyName: payload.family_name ?? null,
    picture: payload.picture ?? null,
    hd: payload.hd ?? null,
    locale: payload.locale ?? null,
  }
  assertAllowedDomain(claims, hostedDomain)
  return claims
}

/** hd claim AND email suffix must match the workspace domain (D4). */
function assertAllowedDomain(claims: GoogleClaims, hostedDomain: string): void {
  const emailDomain = claims.email ? claims.email.split("@")[1]?.toLowerCase() : null
  const ok =
    claims.hd === hostedDomain && emailDomain === hostedDomain.toLowerCase() && claims.email !== null
  if (!ok) {
    throw new OAuthRejectedError(`Login allowed only for @${hostedDomain} accounts.`)
  }
}

// ---------------------------------------------------------------------------
// Person matching (spec 1.x: exact email → normalized name → unknown)
// ---------------------------------------------------------------------------

export type MatchResult = {
  personId: string | null
  /** How the match was made ("email" | "name" | "none"). */
  method: "email" | "name" | "none"
  matched: boolean
}

export async function matchPerson(claims: GoogleClaims): Promise<MatchResult> {
  if (claims.email) {
    const byEmail = await getPersonByEmail(claims.email)
    if (byEmail) return { personId: byEmail.id, method: "email", matched: true }
  }
  const canonical = normalizePersonName(claims.name ?? "")
  if (canonical) {
    const byName = await getPersonByCanonical(canonical)
    if (byName) return { personId: byName.id, method: "name", matched: true }
  }
  return { personId: null, method: "none", matched: false }
}

// ---------------------------------------------------------------------------
// Callback orchestration (design D3: injectable verifier for offline tests)
// ---------------------------------------------------------------------------

/** State CSRF failure — the route maps this to 400 and refuses the exchange. */
export class StateMismatchError extends Error {
  constructor() {
    super("OAuth state mismatch.")
    this.name = "StateMismatchError"
  }
}

/** Rejected token (bad iss/aud/exp/hd) or missing id_token. */
export class OAuthRejectedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "OAuthRejectedError"
  }
}

export type OAuthCallbackInput = {
  code: string
  /** oauth_verifier cookie value. */
  verifier: string
  /** Raw oauth_state cookie value (HMAC-signed). */
  stateCookie: string | null
  /** ?state= value Google sent back. */
  stateParam: string | null
  ip: string | null
  userAgent: string | null
  now?: Date
}

export type OAuthCallbackResult = {
  personId: string | null
  email: string
  matched: boolean
  matchMethod: "email" | "name" | "none"
  loginAt: string
  /** login_logs row id — the route schedules geolocation on it. */
  logId: string
  /**
   * Staff (supervisor/PM) resolved from `auth_custom.profiles` (2026-11-26).
   * When set, the caller creates the supervisor session and redirects by role;
   * the person login/log path is skipped. Null for employees.
   */
  staff: StaffLogin | null
}

/** Sesión de staff resuelta desde la identidad de la plataforma. */
export type StaffLogin = {
  userId: string
  role: "supervisor" | "pm"
  email: string
}

/**
 * Staff por email: solo en el driver Supabase, donde `users` ya está linkeado
 * a `auth_custom.profiles`. En libsql/dev no existe la tabla y el login legacy
 * con clave sigue vigente.
 */
async function defaultResolveStaff(email: string): Promise<StaffLogin | null> {
  if (getDbDriver() !== "supabase") return null
  const user = await getUserByUsername(email)
  if (!user) return null
  if (user.role !== "supervisor" && user.role !== "pm") return null
  return { userId: user.id, role: user.role, email }
}

/**
 * Full callback pipeline: state check → exchange → verify → match →
 * persist claims → login log. Throws StateMismatchError (400) or
 * OAuthRejectedError (400) on any rejection; network/DB errors bubble up.
 */
export async function handleOAuthCallback(
  input: OAuthCallbackInput,
  deps: {
    exchange?: TokenExchanger
    verifyToken?: TokenVerifier
    /** Override para tests; default = profiles (solo Supabase). */
    resolveStaff?: (email: string) => Promise<StaffLogin | null>
  } = {},
): Promise<OAuthCallbackResult> {
  const { hostedDomain } = getGoogleConfig()

  // 1. State CSRF: signed cookie must verify AND match the URL param.
  const signed = input.stateCookie ? verify(input.stateCookie) : null
  if (!signed || !input.stateParam || !safeEqual(signed, input.stateParam)) {
    throw new StateMismatchError()
  }

  // 2. Server-only exchange with the PKCE verifier.
  const exchange = deps.exchange ?? exchangeGoogleCode
  const { idToken, refreshToken } = await exchange(input.code, input.verifier)

  // 3. Verify the id_token (iss/aud/exp via library + hd rule here).
  const verifyToken = deps.verifyToken ?? verifyGoogleIdToken
  const claims = await verifyToken(idToken)
  assertAllowedDomain(claims, hostedDomain)

  // 3.5 Staff (supervisor/PM): la identidad manda desde profiles. No hay
  // persona ni login_log: la sesión de staff se crea en el route.
  const resolveStaff = deps.resolveStaff ?? defaultResolveStaff
  const staff = claims.email ? await resolveStaff(claims.email) : null
  if (staff) {
    return {
      personId: null,
      email: claims.email ?? "",
      matched: true,
      matchMethod: "email",
      loginAt: (input.now ?? new Date()).toISOString(),
      logId: "",
      staff,
    }
  }

  // 4. Match person (email → canonical name → unknown).
  const match = await matchPerson(claims)

  // 5. Persist Google claims on the matched person (spec: claims persisted).
  if (match.personId) {
    await upsertGoogleClaims(match.personId, claims)
    // Fase 1 meetings: Google entrega el refresh_token solo la primera vez
    // que se aprueba el scope de calendar → se persiste CIFRADO. Los usuarios
    // ya logueados lo reciben en el siguiente login (re-consentimiento).
    if (refreshToken) {
      await setGoogleRefreshToken(match.personId, refreshToken)
    }
  }

  // 6. Login log with the matched flag (matched=0 = supervisor alert).
  // Use successful authentication time, not callback start before token exchange.
  const loginAt = (input.now ?? new Date()).toISOString()
  const log = await insertLog({
    personId: match.personId,
    email: claims.email ?? "",
    loggedInAt: loginAt,
    ip: input.ip,
    userAgent: input.userAgent,
    matched: match.matched,
    captureArrival: true,
  })

  return {
    personId: match.personId,
    email: claims.email ?? "",
    matched: match.matched,
    matchMethod: match.method,
    loginAt: log.loggedInAt,
    logId: log.id,
    staff: null,
  }
}
