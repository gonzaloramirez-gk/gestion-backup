import { NextResponse } from "next/server"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/**
 * Estado del día para la sesión activa. NUNCA incluye la solución mientras la
 * partida sigue en juego (anti-cheat).
 */
export async function GET() {
  try {
    const [{ getLeagueEmail }, { getWordleDb }, { getDayState }] = await Promise.all([
      import("@/lib/wordle/identity"),
      import("@/lib/wordle/db"),
      import("@/lib/wordle/service"),
    ])
    const email = await getLeagueEmail()
    if (!email) return NextResponse.json({ error: "unauthorized" }, { status: 401 })
    const db = await getWordleDb()
    const state = await getDayState(db, email)
    return NextResponse.json(state)
  } catch (err) {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
    return NextResponse.json({ error: "server_error", detail }, { status: 500 })
  }
}