import { NextResponse, type NextRequest } from "next/server"

import { getAppUrl } from "@/lib/app-url"
import { getPersonSession } from "@/lib/auth"
import { normalizeIp } from "@/lib/ip"
import { recordPersonOpen } from "@/lib/services/daily-tasks"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * POST /api/mis-tareas/open — passive tracking (design D6).
 *
 * Plain form POST from the task card. The session is re-validated here
 * (lazy midnight ART expiry — sesión diaria): expired → cookie destroyed
 * (inside getPersonSession) + 303 to /mis-tareas/login. Otherwise the open
 * event is recorded and the browser is 303-redirected to the frozen
 * link_snapshot — 303 forces a GET for BOTH outcomes, so the AppScript link
 * opens exactly once and never re-POSTs.
 *
 * POST-only ON PURPOSE: every hit appends an open event (two clicks = two
 * events, first-open = earliest), so the endpoint is not idempotent. A GET
 * would let link prefetchers and crawlers fabricate opens — keep it POST.
 */
export async function POST(request: NextRequest): Promise<Response> {
  const session = await getPersonSession()
  if (!session) {
    // Detrás de un proxy (Dokploy/Traefik) el Host puede no ser el público.
    return NextResponse.redirect(new URL("/mis-tareas/login", getAppUrl() ?? request.url), 303)
  }

  let assignmentId = ""
  try {
    const formData = await request.formData()
    assignmentId = String(formData.get("assignmentId") ?? "")
  } catch {
    // Cuerpo malformado: redirect seguro en vez de 5xx.
    return NextResponse.redirect(new URL("/mis-tareas", getAppUrl() ?? request.url), 303)
  }

  const forwarded = request.headers.get("x-forwarded-for")
  const ip = normalizeIp(forwarded?.split(",")[0]?.trim() || request.headers.get("x-real-ip"))
  const userAgent = request.headers.get("user-agent")

  try {
    const outcome = await recordPersonOpen(session.personId, assignmentId, { ip, userAgent })

    if (outcome.status === "opened") {
      return NextResponse.redirect(toSafeRedirect(outcome.redirectTo, request), 303)
    }
  } catch {
    // Fallo de DB a mitad de camino: redirect seguro en vez de 5xx.
  }
  // Unknown assignment / not theirs / not today (or unmatched person).
  return NextResponse.redirect(new URL("/mis-tareas", getAppUrl() ?? request.url), 303)
}

/**
 * El link_snapshot lo tipea un supervisor en el banco — puede venir relativo
 * o malformado, y NextResponse.redirect lanza con eso (5xx). Solo se acepta
 * una URL absoluta https; cualquier otra cosa vuelve a /mis-tareas.
 */
function toSafeRedirect(raw: string, request: NextRequest): URL {
  try {
    const url = new URL(raw)
    if (url.protocol === "https:") return url
  } catch {
    // Relativa o malformada → fallback abajo.
  }
  return new URL("/mis-tareas", getAppUrl() ?? request.url)
}
