import { NextResponse } from "next/server"
import { cookies } from "next/headers"

import { PERSON_SESSION_COOKIE, verify } from "@/lib/auth"
import { getPersonById } from "@/lib/db/repos/people"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * GET /api/session-status — estado de sesión para la extensión de Chrome.
 *
 * Contrato:
 *   - La extensión lee la cookie `person_session` (httpOnly, pero accesible
 *     vía chrome.cookies API del perfil) y la envía en el header
 *     `Authorization: Bearer <token>`.
 *   - Alternativamente, si la consulta se hace desde el MISMO dominio
 *     (o con credentials include), la cookie viaja sola y no hace falta
 *     header.
 *
 * Respuesta 200 JSON:
 *   { "loggedIn": true, "email": "gonzalo.ramirez@grupokelsoft.com",
 *     "loginAt": "2026-08-14T12:00:00.000Z", "today": true }
 *   { "loggedIn": false }
 *
 * `today` = loginAt es de hoy (fecha ART). La extensión bloquea la
 * navegación cuando loggedIn=false o today=false.
 */
export async function GET(request: Request): Promise<Response> {
  // 1. Token: header Authorization (extensión) o cookie (mismo origen).
  const authHeader = request.headers.get("authorization")
  let token: string | null = null
  if (authHeader?.startsWith("Bearer ")) {
    token = authHeader.slice(7).trim()
  } else {
    const cookieStore = await cookies()
    token = cookieStore.get(PERSON_SESSION_COOKIE)?.value ?? null
  }
  if (!token) {
    return NextResponse.json({ loggedIn: false })
  }

  // 2. Validar el token (HMAC + expiración lazy 09:00 ART).
  // getPersonSession lee de cookies; acá validamos el token directo.
  const session = await parsePersonSessionToken(token)
  if (!session) {
    return NextResponse.json({ loggedIn: false })
  }

  // 3. Resolver el email corporativo de la persona (para que la extensión
  //    pueda compararlo con el perfil de Chrome si quiere).
  const person = session.personId ? await getPersonById(session.personId) : undefined
  const email = person?.googleEmail ?? null

  return NextResponse.json({
    loggedIn: true,
    personId: session.personId,
    email,
    loginAt: session.loginAt,
    today: isTodayArt(session.loginAt),
  })
}

// ---------------------------------------------------------------------------
// Helpers (misma lógica que lib/auth pero sin depender de cookies())
// ---------------------------------------------------------------------------

type ParsedSession = { personId: string | null; loginAt: string }

async function parsePersonSessionToken(token: string): Promise<ParsedSession | null> {
  const payload = verify(token)
  if (!payload) return null
  try {
    const parsed = JSON.parse(payload) as ParsedSession
    if (typeof parsed.personId !== "string" && parsed.personId !== null) return null
    if (typeof parsed.loginAt !== "string") return null
    if (isBeforeToday9am(parsed.loginAt)) return null
    return parsed
  } catch {
    return null
  }
}

/** ¿loginAt es anterior a hoy 09:00 ART? (misma regla que la sesión). */
function isBeforeToday9am(loginAt: string): boolean {
  const d = new Date(loginAt)
  if (Number.isNaN(d.getTime())) return true
  // Hoy 09:00 ART = hoy 12:00 UTC.
  const now = new Date()
  const today9amUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 12, 0, 0)
  return d.getTime() < today9amUtc
}

/** ¿la fecha ART de loginAt es hoy? (hoy ART empieza 12:00 UTC del día previo). */
function isTodayArt(loginAt: string): boolean {
  const d = new Date(loginAt)
  if (Number.isNaN(d.getTime())) return false
  // Fecha ART = UTC-3: sumar 3h y tomar el día UTC.
  const art = new Date(d.getTime() + 3 * 3600 * 1000)
  const now = new Date()
  const nowArt = new Date(now.getTime() + 3 * 3600 * 1000)
  return (
    art.getUTCFullYear() === nowArt.getUTCFullYear() &&
    art.getUTCMonth() === nowArt.getUTCMonth() &&
    art.getUTCDate() === nowArt.getUTCDate()
  )
}
