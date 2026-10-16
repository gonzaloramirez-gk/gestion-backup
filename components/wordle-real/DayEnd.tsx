"use client"
import { evaluateTiles } from "@/lib/wordle/league"
import { Button } from "@/components/ui/button"
import { getStoredEmail } from "./league"
import { useToast } from "./GameProvider"
import Modal from "./Modal"
import React from "react"

const pad = (n: number) => String(n).padStart(2, "0")
const tileEmoji = (t: string) => (t === "correct" ? "🟩" : t === "present" ? "🟨" : "⬛")

/** próxima renovación: 9:00 AR = 12:00 UTC (AR no tiene horario de verano). */
const msUntilNextWord = (now: number): number => {
  const d = new Date(now)
  let target = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 12, 0, 0)
  if (target <= now) target += 24 * 3600 * 1000
  return target - now
}

// Canal de la célula: la app de escritorio lo abre directo; si no está instalada, usar el navegador.
const SLACK_DEEP_LINK = "slack://channel?team=T02G9RZ3K9A&id=C067KJ4LPJL"
const SLACK_WEB_URL = "https://app.slack.com/client/T02G9RZ3K9A/C067KJ4LPJL"

interface AttemptEnd {
  play_date: string
  attempts_used: number
  won: number
  score: number
  hint_used: number
  solution: string | null
  guesses: string[]
}

export default function DayEnd({ won, playDate }: { won: boolean; playDate: string }) {
  const { addToast } = useToast()
  const [attempt, setAttempt] = React.useState<AttemptEnd | null>(null)
  const [now, setNow] = React.useState(() => Date.now())
  const [shareOpen, setShareOpen] = React.useState(false)
  const armedRef = React.useRef(false)

  React.useEffect(() => {
    const email = getStoredEmail()
    if (email && playDate) {
      fetch(`/api/wordle/attempts?email=${encodeURIComponent(email)}&date=${encodeURIComponent(playDate)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => d?.attempt && setAttempt(d.attempt))
        .catch(() => {})
    }
  }, [playDate])

  React.useEffect(() => {
    const t = setInterval(() => {
      const n = Date.now()
      setNow(n)
      // Llegó la próxima palabra: entrar solo. Se arma cuando falta <1h para no
      // recargar en loop si se abre la página recién renovada.
      const left = msUntilNextWord(n)
      if (left < 3600 * 1000) armedRef.current = true
      else if (armedRef.current && left > 23.5 * 3600 * 1000) window.location.reload()
    }, 1000)
    return () => clearInterval(t)
  }, [])

  const shareText = React.useMemo(() => {
    if (!attempt) return ""
    // Grilla de emojis del intento final (paridad con el share del clon).
    const rows = attempt.solution
      ? attempt.guesses.map((g) => evaluateTiles(g, attempt.solution as string).map(tileEmoji).join("")).join("\n")
      : ""
    const scoreLine = `${attempt.attempts_used}/6 · ${attempt.score} pts${attempt.hint_used ? " · 💡" : ""}`
    // Se presume solo de una o de dos (y sin pista): de la 3era en adelante, humildad.
    const flex =
      attempt.won && !attempt.hint_used
        ? attempt.attempts_used === 1
          ? "¡De una! 🧉🔥"
          : attempt.attempts_used === 2
            ? "En dos nomás 😎"
            : ""
        : ""
    return `Wordle Kelsoft Matcheador ${attempt.play_date}\n${attempt.won ? scoreLine : "X/6 · 0 pts"}${flex ? `\n${flex}` : ""}${rows ? `\n${rows}` : ""}`
  }, [attempt])

  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(shareText)
      addToast("Copiado, pegalo en Slack")
    } catch {
      addToast("No se pudo copiar: seleccionalo a mano")
    }
  }

  const left = msUntilNextWord(now)
  const hh = Math.floor(left / 3600000)
  const mm = Math.floor((left % 3600000) / 60000)
  const ss = Math.floor((left % 60000) / 1000)

  const word = attempt?.solution ?? null

  return (
    <section className="mx-auto flex w-full max-w-md grow flex-col items-center justify-center px-6 py-8 text-center">
      <p className="font-karnak-condensed text-3xl font-bold sm:text-4xl">{won ? "¡La sacaste!" : "No salió esta vez"}</p>

      {!won && word && (
        <div className="mt-5">
          <p className="font-karnak text-sm font-semibold tracking-widest uppercase opacity-70">La palabra era</p>
          <p className="font-karnak-condensed mt-1 text-5xl font-bold tracking-wide uppercase sm:text-6xl">{word}</p>
        </div>
      )}

      {attempt && (
        <p className="mt-4 text-sm font-semibold">
          {attempt.score} pts · {attempt.attempts_used} {attempt.attempts_used === 1 ? "intento" : "intentos"}
          {attempt.hint_used ? " · 💡" : ""}
        </p>
      )}

      {attempt && (
        <button
          onClick={() => setShareOpen(true)}
          className="mt-4 cursor-pointer rounded-full bg-black px-5 py-2 text-sm font-bold text-white transition hover:scale-105 dark:bg-white dark:text-black"
        >
          Compartir en Slack
        </button>
      )}

      <Modal isOpen={shareOpen} onClose={() => setShareOpen(false)} title="Compartir resultado" subTitle="Pegalo en el canal de la célula">
        <textarea
          readOnly
          value={shareText}
          rows={8}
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

      <div className="mt-8">
        <p className="text-xs font-bold tracking-widest uppercase opacity-70">Próxima palabra en</p>
        <p className="font-karnak-condensed mt-1 text-5xl font-bold tabular-nums sm:text-6xl">{pad(hh)}:{pad(mm)}:{pad(ss)}</p>
      </div>
      <p className="mt-6 text-sm opacity-70">Mientras tanto, mirá el ranking con el trofeo.</p>
    </section>
  )
}
