import { NextResponse, type NextRequest } from "next/server"

import { getAppUrl } from "@/lib/app-url"
import { createPersonSession, PERSON_SESSION_COOKIE } from "@/lib/auth"
import { getPersonById, listPeople } from "@/lib/db/repos/people"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * GET /api/auth/dev/login — DEV-ONLY bypass: creates a person_session for any
 * existing person, skipping Google OAuth. Useful to test /mis-tareas locally
 * without the OAuth dance.
 *
 * Guard: returns 404 in production (NODE_ENV=production), so the endpoint
 * never exists on Vercel — same hide-in-prod pattern as SESSION_SECRET's
 * fail-fast. The proxy passes /api/auth/* through, so no session is needed to
 * reach this route.
 *
 * Query params:
 *   ?person=<people.id>        exact person id (default: first person by name)
 *   ?redirect=/mis-tareas/...  where to land after login (internal path only)
 *   ?list=1                    print available people as JSON, no login
 */
export async function GET(request: NextRequest): Promise<Response> {
  if (process.env.NODE_ENV === "production") {
    return new Response("Not found", { status: 404 })
  }

  const searchParams = request.nextUrl.searchParams

  if (searchParams.get("list") === "1") {
    const people = await listPeople()
    return Response.json(
      people.map((person) => ({ id: person.id, name: person.displayName, email: person.googleEmail })),
    )
  }

  const requested = searchParams.get("person")
  const person = requested ? await getPersonById(requested) : (await listPeople())[0]

  if (!person) {
    const people = await listPeople()
    return Response.json(
      {
        error: "No matching person.",
        hint: requested ? `Person '${requested}' not found.` : "No people in the DB yet.",
        people: people.map((p) => ({ id: p.id, name: p.displayName })),
      },
      { status: 404 },
    )
  }

  const session = await createPersonSession(person.id)

  // Internal path only — never redirect to an external URL.
  const rawRedirect = searchParams.get("redirect")
  const target = rawRedirect?.startsWith("/") ? rawRedirect : "/mis-tareas"

  // Same pattern as the Google callback: set the cookie directly on the
  // redirect response for guaranteed delivery. Detrás de un proxy (Dokploy/
  // Traefik) el Host puede no ser el público → APP_URL manda.
  const response = NextResponse.redirect(new URL(target, getAppUrl() ?? request.url), 303)
  response.cookies.set(PERSON_SESSION_COOKIE, session.token, {
    httpOnly: true,
    // Dev-only route (404 in production), so secure is never relevant here.
    secure: false,
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 7, // 7 days; real expiry is the 09:00 ART check
  })
  return response
}
