"use client"

/**
 * Podio final de la liga (paridad con `src/app/League/FinalPodium.tsx` del
 * clon): se muestra cuando el estado del día es `finished` (desde el cierre
 * 2026-11-24). Ranking + festejo medido (confeti solo si estás en el podio) +
 * compartir en Slack con copia al portapapeles.
 *
 * 2026-11-20 (pedido del usuario):
 * - La tabla principal es la de MATCHEADORES (`users`), no la del viewer: el
 *   podio es el de la liga. Las cuentas internas ven además su tabla de
 *   supervisores aparte.
 * - Los jugadores con el MISMO puntaje comparten puesto y se muestran juntos
 *   (ranking denso: 1, 1, 2, 3). El podio y la tabla usan el mismo número.
 */
import * as React from "react"

import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

import { formatPlayerName, getStoredEmail, groupFinalPodium, rankingRowsWithOwn } from "./league"
import { useToast } from "./GameProvider"
import Modal from "./Modal"

const MEDALS = ["🥇", "🥈", "🥉"]

// Canal de la célula: la app de escritorio lo abre directo; si no está instalada, usar el navegador.
const SLACK_DEEP_LINK = "slack://channel?team=T02G9RZ3K9A&id=C067KJ4LPJL"
const SLACK_WEB_URL = "https://app.slack.com/client/T02G9RZ3K9A/C067KJ4LPJL"

type TotalRow = { email: string; total: number; played: number; wins: number; streak: number }

interface RankingResponse {
  playDate: string
  daily: { email: string; attempts_used: number; won: number; score: number }[]
  /** Tabla por defecto del viewer (empleado → usuarios; interna → supervisores). */
  total: TotalRow[]
  /** Empleados (matcheadores). Siempre presente. */
  users: TotalRow[]
  /** Cuentas internas (supervisor + PM). `null` = el viewer es empleado. */
  supervisors: TotalRow[] | null
  db: boolean
}

/** Fila con el puesto del ranking denso (mismo puntaje = mismo puesto). */
type PositionedRow = TotalRow & { rank: number }

function positionedRows(rows: readonly TotalRow[]): PositionedRow[] {
  return groupFinalPodium(rows).flatMap((group) =>
    group.players.map((player) => ({ ...player, rank: group.rank })),
  )
}

function playerLine(row: PositionedRow): string {
  return `${row.total} pts · ${row.wins}/${row.played} ganados${row.streak > 0 ? ` · 🔥${row.streak}` : ""}`
}

export default function FinalPodium() {
  const { addToast } = useToast()
  const [data, setData] = React.useState<RankingResponse | null>(null)
  const [shareOpen, setShareOpen] = React.useState(false)
  const celebratedRef = React.useRef(false)
  const own = getStoredEmail()

  React.useEffect(() => {
    const email = getStoredEmail()
    if (!email) return
    fetch(`/api/wordle/ranking?email=${encodeURIComponent(email)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((r) => r && setData(r))
      .catch(() => {})
  }, [])

  // Tabla principal: la de matcheadores. `users` siempre viaja; `total` queda
  // como fallback por compatibilidad de shape.
  const main = data ? (data.users ?? data.total) : []
  const mainGroups = groupFinalPodium(main)
  const positioned = positionedRows(main)
  const ownIndex = positioned.findIndex((r) => r.email === own)
  const ownRank = ownIndex >= 0 ? positioned[ownIndex].rank : -1
  const ownTotal = ownIndex >= 0 ? positioned[ownIndex].total : 0
  const staffPositioned = data?.supervisors ? positionedRows(data.supervisors) : []

  // Festejo medido: campeón triple lluvia, podio simple, resto nada.
  React.useEffect(() => {
    if (!data || celebratedRef.current || ownRank < 1 || ownRank > 3) return
    celebratedRef.current = true
    import("canvas-confetti")
      .then(({ default: fire }) => {
        fire({ particleCount: 120, spread: 80, origin: { y: 0.6 } })
        if (ownRank === 1) {
          setTimeout(() => fire({ particleCount: 60, angle: 60, spread: 60, origin: { x: 0 } }), 400)
          setTimeout(() => fire({ particleCount: 60, angle: 120, spread: 60, origin: { x: 1 } }), 700)
        }
      })
      .catch(() => {})
  }, [data, ownRank])

  const shareText = (() => {
    if (!data) return ""
    const lines = mainGroups.slice(0, 3).flatMap((group) =>
      group.players.map(
        (player) => `${MEDALS[group.rank - 1] ?? `${group.rank}.`} ${formatPlayerName(player.email)} · ${player.total} pts`,
      ),
    )
    const ownLine =
      ownIndex >= 0
        ? ownRank <= 3
          ? "¡Estoy en el podio! 🏆"
          : `Yo: ${ownRank}º con ${ownTotal} pts`
        : ""
    return ["🏆 Wordle Kelsoft Matcheador — La liga llegó a su fin", ...lines, ownLine]
      .filter(Boolean)
      .join("\n")
  })()

  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(shareText)
      addToast("Copiado, pegalo en Slack")
    } catch {
      addToast("No se pudo copiar: seleccionalo a mano")
    }
  }

  if (!data) return <p className="mx-auto px-6 py-10 text-center text-sm font-semibold">Armando el podio…</p>

  const [first, second, third] = mainGroups
  const { top, ownRow } = rankingRowsWithOwn(positioned, own)

  const renderRow = (r: PositionedRow) => (
    <li
      key={r.email}
      className={cn("flex items-center justify-between border-b px-1 py-1 text-sm", {
        "rounded bg-amber-100 font-bold dark:bg-amber-900/30": r.email === own,
      })}
    >
      <span>
        {r.rank <= 3 ? MEDALS[r.rank - 1] : `${r.rank}.`} {formatPlayerName(r.email)}
      </span>
      <span className="font-bold">{playerLine(r)}</span>
    </li>
  )

  return (
    <section className="mx-auto flex w-full max-w-md grow flex-col items-center px-6 py-8 text-center">
      <p className="text-xs font-bold tracking-widest uppercase opacity-70">Fin de la liga</p>
      <h2 className="font-karnak-condensed mt-1 mb-1 text-3xl leading-tight font-bold">
        La liga del Wordle de Matcheador llegó a su fin
      </h2>
      <p className="mb-6 text-sm font-semibold opacity-80">Podio final 🏆</p>

      {first && (
        <div className="mb-4 w-full rounded-lg border-2 border-amber-400 bg-amber-50 px-4 py-4 dark:border-amber-600 dark:bg-amber-950/30">
          <p className="text-4xl">🥇</p>
          {first.players.map((player) => (
            <p key={player.email} className="font-karnak-condensed mt-1 text-2xl font-bold">
              {formatPlayerName(player.email)}
              {player.email === own ? " (vos)" : ""}
            </p>
          ))}
          <p className="text-sm font-semibold">
            {first.players[0]!.total} pts
            {first.players.length > 1 ? " · empatados" : ""}
          </p>
          {ownRank === 1 && <p className="mt-1 text-sm font-bold">¡Campeón! 🧉🔥</p>}
        </div>
      )}

      <div className="mb-6 grid w-full grid-cols-2 gap-2">
        {[second, third].map(
          (group, i) =>
            group && (
              <div
                key={group.rank}
                className="rounded-lg border border-neutral-200 px-3 py-3 dark:border-neutral-700"
              >
                <p className="text-2xl">{MEDALS[i + 1]}</p>
                {group.players.map((player) => (
                  <p key={player.email} className="font-bold">
                    {formatPlayerName(player.email)}
                    {player.email === own ? " (vos)" : ""}
                  </p>
                ))}
                <p className="text-sm font-semibold">
                  {group.players[0]!.total} pts
                  {group.players.length > 1 ? " · empatados" : ""}
                </p>
              </div>
            ),
        )}
      </div>

      {ownIndex >= 0 && (
        <p className="mb-4 text-sm font-semibold">
          {ownRank === 1
            ? "Te quedaste con la liga."
            : `Quedaste ${ownRank}º con ${ownTotal} pts.`}
        </p>
      )}

      <button
        onClick={() => setShareOpen(true)}
        className="cursor-pointer rounded-full bg-black px-5 py-2 text-sm font-bold text-white transition hover:scale-105 dark:bg-white dark:text-black"
      >
        Compartir en Slack
      </button>

      <Modal
        isOpen={shareOpen}
        onClose={() => setShareOpen(false)}
        title="Compartir resultado final"
        subTitle="Pegalo en el canal de la célula"
      >
        <textarea
          readOnly
          value={shareText}
          rows={7}
          onFocus={(e) => e.target.select()}
          className="w-full rounded border border-neutral-300 bg-neutral-50 p-3 font-mono text-sm whitespace-pre-wrap dark:border-neutral-700 dark:bg-neutral-900"
        />
        <div className="mt-4 flex flex-row justify-end gap-2">
          <Button className="bg-neutral-400! dark:bg-neutral-600!" onClick={() => (window.location.href = SLACK_DEEP_LINK)}>
            Abrir app
          </Button>
          <Button onClick={onCopy}>Copiar</Button>
        </div>
        <p className="mt-2 text-right text-xs opacity-70">
          <button onClick={() => window.open(SLACK_WEB_URL, "_blank")} className="cursor-pointer underline hover:opacity-100">
            o abrir en el navegador
          </button>
        </p>
      </Modal>

      <h3 className="mt-8 mb-2 text-sm font-bold tracking-widest uppercase">Tabla final</h3>
      <ol className="w-full space-y-1 text-left">
        {top.map((r) => renderRow(r))}
        {ownRow ? (
          <>
            <li aria-hidden className="py-0.5 text-center text-xs opacity-50">
              …
            </li>
            {renderRow(ownRow)}
          </>
        ) : null}
      </ol>

      {staffPositioned.length > 0 ? (
        <details className="mt-6 w-full text-left">
          <summary className="cursor-pointer text-xs font-semibold tracking-widest uppercase opacity-80">
            Tabla de supervisores
          </summary>
          <ol className="mt-2 space-y-1">{staffPositioned.slice(0, 10).map((r) => renderRow(r))}</ol>
        </details>
      ) : null}
    </section>
  )
}
