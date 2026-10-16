import { NextResponse } from "next/server"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request: Request) {
  const url = new URL(request.url)
  const email = url.searchParams.get("email")
  const date = url.searchParams.get("date")
  if (!email || !date) return NextResponse.json({ error: "bad_request" }, { status: 400 })
  try {
    const [{ getWordleDb }, { getAttempt }, { getDailyWordByDate }] = await Promise.all([import("@/lib/wordle/db"), import("@/lib/wordle/store"), import("@/lib/wordle/store")])
    const db = await getWordleDb()
    const attempt = await getAttempt(db, email, date)
    const daily = await getDailyWordByDate(db, date)
    return NextResponse.json({ attempt, solution: daily?.word ?? null })
  } catch (err) {
    return NextResponse.json({ error: "server_error", detail: err instanceof Error ? err.message : String(err) }, { status: 500 })
  }
}