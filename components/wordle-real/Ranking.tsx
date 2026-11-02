"use client"
import { ChevronRight } from "lucide-react"
import React from "react"

import { formatPlayerName, getStoredEmail, RANKING_TOP, rankingRowsWithOwn } from "./league"
import { cn } from "@/lib/utils"

const MEDALS = ["🥇", "🥈", "🥉"]

type TotalRow = { email: string; total: number; played: number; wins: number; streak: number }

interface RankingResponse {
  playDate: string
  daily: { email: string; attempts_used: number; won: number; score: number }[]
  /** Tabla por defecto del viewer (empleado → usuarios; interna → supervisores). */
  total: TotalRow[]
  /** Empleados. Siempre presente. */
  users: TotalRow[]
  /** Cuentas internas (supervisor + PM). `null` = el viewer es empleado. */
  supervisors: TotalRow[] | null
  viewerKind?: "supervisor" | "person"
  db: boolean
}

export default function Ranking() {
  const [data, setData] = React.useState<RankingResponse | null>(null)
  const [showUsers, setShowUsers] = React.useState(false)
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

  // `supervisors` sólo viaja para cuentas internas: es el flag de la UI.
  const isStaff = Array.isArray(data.supervisors)
  const primary = data.total ?? []
  const usersList = data.users ?? []
  const primaryView = rankingRowsWithOwn(primary, own)
  const usersView = rankingRowsWithOwn(usersList, own)

  const renderRow = (r: TotalRow, position: number) => (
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

  const renderTable = (
    rows: { top: TotalRow[]; ownRow: TotalRow | null; ownIndex: number },
    total: number,
  ) => (
    <>
      <p className="mb-2 text-center text-xs opacity-70">
        Top {Math.min(RANKING_TOP, total)} de {total} jugadores
      </p>
      <ol className="space-y-1">
        {rows.top.map((r, i) => renderRow(r, i))}
        {rows.ownRow ? (
          <>
            <li aria-hidden className="py-0.5 text-center text-xs opacity-50">
              …
            </li>
            {renderRow(rows.ownRow, rows.ownIndex)}
          </>
        ) : null}
      </ol>
    </>
  )

  return (
    <section className="mx-auto w-full max-w-md px-4 pb-6">
      <h2 className="mb-2 text-center text-sm font-bold tracking-widest uppercase">
        {isStaff ? "Supervisores" : "Tabla general"}
      </h2>
      {primary.length === 0 ? (
        <p className="text-center text-sm opacity-70">
          {data.db ? "Sin puntos todavía." : "Ranking disponible cuando se configure la base (Turso)."}
        </p>
      ) : (
        renderTable(primaryView, primary.length)
      )}

      {isStaff ? (
        <div className="mt-4 border-t border-foreground/10 pt-2">
          <button
            type="button"
            onClick={() => setShowUsers((open) => !open)}
            aria-expanded={showUsers}
            className="flex w-full cursor-pointer items-center gap-1.5 text-xs font-semibold tracking-widest uppercase opacity-80 transition hover:opacity-100"
          >
            <ChevronRight
              size={14}
              aria-hidden
              className={cn("transition-transform", showUsers && "rotate-90")}
            />
            Ranking de usuarios ({usersList.length})
          </button>
          {showUsers ? (
            <div className="mt-2">
              {usersList.length === 0 ? (
                <p className="py-2 text-center text-sm opacity-70">Sin puntos todavía.</p>
              ) : (
                renderTable(usersView, usersList.length)
              )}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
