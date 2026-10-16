"use client"

/**
 * Podio final de la liga (paridad con `src/app/League/FinalPodium.tsx` del
 * clon): se muestra cuando el estado del día es `finished`. Ranking + festejo
 * medido (confeti solo si estás en el podio) + compartir en Slack con copia
 * al portapapeles. Nota: el clon además logueaba `logEvent('share')`; el port
 * todavía no tiene endpoint de eventos (paridad pendiente del lado admin).
 */
import * as React from "react"

import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

import { formatPlayerName, getStoredEmail, rankingRowsWithOwn } from "./league"
import { useToast } from "./GameProvider"
import Modal from "./Modal"

const MEDALS = ["🥇", "🥈", "🥉"]

// Canal de la célula: la app de escritorio lo abre directo; si no está instalada, usar el navegador.
const SLACK_DEEP_LINK = "slack://channel?team=T02G9RZ3K9A&id=C067KJ4LPJL"
const SLACK_WEB_URL = "https://app.slack.com/client/T02G9RZ3K9A/C067KJ4LPJL"

interface RankingResponse {
  playDate: string
  daily: { email: string; attempts_used: number; won: number; score: number }[]
  total: { email: string; total: number; played: number; wins: number; streak: number }[]
  db: boolean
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

  const ownIndex = data ? data.total.findIndex((r) => r.email === own) : -1

  // Festejo medido: campeón triple lluvia, podio simple, resto nada.
  React.useEffect(() => {
    if (!data || celebratedRef.current || ownIndex < 0 || ownIndex > 2) return
    celebratedRef.current = true
    import("canvas-confetti")
      .then(({ default: fire }) => {
        fire({ particleCount: 120, spread: 80, origin: { y: 0.6 } })
        if (ownIndex === 0) {
          setTimeout(() => fire({ particleCount: 60, angle: 60, spread: 60, origin: { x: 0 } }), 400)
          setTimeout(() => fire({ particleCount: 60, angle: 120, spread: 60, origin: { x: 1 } }), 700)
        }
      })
      .catch(() => {})
  }, [data, ownIndex])

  const shareText = React.useMemo(() => {
    if (!data) return ""
    const lines = data.total.slice(0, 3).map((r, i) => `${MEDALS[i]} ${formatPlayerName(r.email)} · ${r.total} pts`)
    const ownLine =
      ownIndex >= 0 ? (ownIndex < 3 ? "¡Estoy en el podio! 🏆" : `Yo: ${ownIndex + 1}º con ${data.total[ownIndex].total} pts`) : ""
    return ["🏆 Wordle Kelsoft Matcheador — Resultado final", ...lines, ownLine].filter(Boolean).join("\n")
  }, [data, ownIndex])

  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(shareText)
      addToast("Copiado, pegalo en Slack")
    } catch {
      addToast("No se pudo copiar: seleccionalo a mano")
    }
  }

  if (!data) return <p className="mx-auto px-6 py-10 text-center text-sm font-semibold">Armando el podio…</p>

  const [first, second, third] = data.total
  const { top, ownRow } = rankingRowsWithOwn(data.total, own)

  return (
    <section className="mx-auto flex w-full max-w-md grow flex-col items-center px-6 py-8 text-center">
      <p className="text-xs font-bold tracking-widest uppercase opacity-70">Fin de la liga</p>
      <h2 className="font-karnak-condensed mt-1 mb-6 text-4xl font-bold">Podio final 🏆</h2>

      {first && (
        <div className="mb-4 w-full rounded-lg border-2 border-amber-400 bg-amber-50 px-4 py-4 dark:border-amber-600 dark:bg-amber-950/30">
          <p className="text-4xl">🥇</p>
          <p className="font-karnak-condensed mt-1 text-2xl font-bold">{formatPlayerName(first.email)}</p>
          <p className="text-sm font-semibold">
            {first.total} pts · {first.wins}/{first.played} ganados
            {first.streak > 0 ? ` · 🔥${first.streak}` : ""}
          </p>
          {first.email === own && <p className="mt-1 text-sm font-bold">¡Campeón! 🧉🔥</p>}
        </div>
      )}

      <div className="mb-6 grid w-full grid-cols-2 gap-2">
        {[second, third].map(
          (r, i) =>
            r && (
              <div key={r.email} className="rounded-lg border border-neutral-200 px-3 py-3 dark:border-neutral-700">
                <p className="text-2xl">{MEDALS[i + 1]}</p>
                <p className="font-bold">{formatPlayerName(r.email)}</p>
                <p className="text-sm font-semibold">{r.total} pts</p>
              </div>
            ),
        )}
      </div>

      {ownIndex >= 0 && (
        <p className="mb-4 text-sm font-semibold">
          {ownIndex === 0 ? "Te quedaste con la liga." : `Quedaste ${ownIndex + 1}º con ${data.total[ownIndex].total} pts.`}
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
        {top.map((r, i) => (
          <li
            key={r.email}
            className={cn("flex items-center justify-between border-b px-1 py-1 text-sm", {
              "rounded bg-amber-100 font-bold dark:bg-amber-900/30": r.email === own,
            })}
          >
            <span>
              {i < 3 ? MEDALS[i] : `${i + 1}.`} {formatPlayerName(r.email)}
            </span>
            <span className="font-bold">
              {r.total} pts · {r.wins}/{r.played} ganados
              {r.streak > 0 ? ` · 🔥${r.streak}` : ""}
            </span>
          </li>
        ))}
        {ownRow ? (
          <>
            <li aria-hidden className="py-0.5 text-center text-xs opacity-50">
              …
            </li>
            <li
              key={ownRow.email}
              className="flex items-center justify-between rounded border-b bg-amber-100 px-1 py-1 text-sm font-bold dark:bg-amber-900/30"
            >
              <span>
                {ownIndex + 1}. {formatPlayerName(ownRow.email)}
              </span>
              <span className="font-bold">
                {ownRow.total} pts · {ownRow.wins}/{ownRow.played} ganados
                {ownRow.streak > 0 ? ` · 🔥${ownRow.streak}` : ""}
              </span>
            </li>
          </>
        ) : null}
      </ol>
    </section>
  )
}
