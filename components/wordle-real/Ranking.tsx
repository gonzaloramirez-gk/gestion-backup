"use client"
import { formatPlayerName, getStoredEmail, RANKING_TOP, rankingRowsWithOwn } from "./league"
import { cn } from "@/lib/utils"
import React from "react"

const MEDALS = ["🥇", "🥈", "🥉"]
interface RankingResponse {
  playDate: string
  daily: { email: string; attempts_used: number; won: number; score: number }[]
  total: { email: string; total: number; played: number; wins: number; streak: number }[]
  db: boolean
}

export default function Ranking() {
  const [data, setData] = React.useState<RankingResponse | null>(null)
  const own = getStoredEmail()

  React.useEffect(() => {
    const email = getStoredEmail()
    if (!email) return
    fetch(`/api/wordle/ranking?email=${encodeURIComponent(email)}`)
      .then((r) => r.json())
      .then((r) => r && setData(r))
      .catch(() => {})
  }, [])

  if (!data) return null

  const { top, ownRow, ownIndex } = rankingRowsWithOwn(data.total, own)

  const renderRow = (r: RankingResponse["total"][number], position: number) => (
    <li
      key={r.email}
      className={cn("flex items-center justify-between border-b px-1 py-1 text-sm", {
        "rounded bg-amber-100 font-bold dark:bg-amber-900/30": r.email === own,
      })}
    >
      <span>
        {position < 3 ? MEDALS[position] : `${position + 1}.`} {formatPlayerName(r.email)}
      </span>
      <span className="font-bold">
        {r.total} pts · {r.wins}/{r.played} ganados
        {r.streak > 0 ? ` · 🔥${r.streak}` : ""}
      </span>
    </li>
  )

  return (
    <section className="mx-auto w-full max-w-md px-4 pb-6">
      <h2 className="mb-2 text-center text-sm font-bold tracking-widest uppercase">Tabla general</h2>
      {data.total.length === 0 ? (
        <p className="text-center text-sm opacity-70">
          {data.db ? "Sin puntos todavía." : "Ranking disponible cuando se configure la base (Turso)."}
        </p>
      ) : (
        <>
          <p className="mb-2 text-center text-xs opacity-70">
            Top {Math.min(RANKING_TOP, data.total.length)} de {data.total.length} jugadores
          </p>
          <ol className="space-y-1">
            {top.map((r, i) => renderRow(r, i))}
            {ownRow ? (
              <>
                <li aria-hidden className="py-0.5 text-center text-xs opacity-50">
                  …
                </li>
                {renderRow(ownRow, ownIndex)}
              </>
            ) : null}
          </ol>
        </>
      )}
    </section>
  )
}
