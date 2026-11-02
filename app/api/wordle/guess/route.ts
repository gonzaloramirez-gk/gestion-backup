import { NextResponse } from "next/server"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** Registra un intento y devuelve tiles/estado. La solución se evalúa server-side. */
export async function POST(req: Request) {
  try {
    const [{ getLeagueEmail }, { getWordleDb }, { submitGuess }] = await Promise.all([
      import("@/lib/wordle/identity"),
      import("@/lib/wordle/db"),
      import("@/lib/wordle/service"),
    ])
    const email = await getLeagueEmail()
    if (!email) return NextResponse.json({ error: "unauthorized" }, { status: 401 })

    let guess: unknown
    try {
      const body = await req.json()
      guess = body?.guess
    } catch {
      return NextResponse.json({ error: "bad_request" }, { status: 400 })
    }
    if (typeof guess !== "string") return NextResponse.json({ error: "bad_request" }, { status: 400 })

    const db = await getWordleDb()
    const result = await submitGuess(db, email, guess)

    if (!result.ok) {
      const status = result.reason === "already_played" || result.reason === "no_game" ? 409 : 400
      return NextResponse.json({ error: result.reason }, { status })
    }
    return NextResponse.json(result)
  } catch (err) {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
    return NextResponse.json({ error: "server_error", detail }, { status: 500 })
  }
}