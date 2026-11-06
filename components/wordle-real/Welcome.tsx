"use client"

import { useApp } from "./AppContext"
import { useGame } from "./GameContext"
import { clearStoredEmail, getStoredEmail, setStoredEmail } from "./league"
import { Button } from "@/components/ui/button"
import { format } from "date-fns"
import { es } from "date-fns/locale"
import React from "react"

export const getLeagueEnabled = true
export const setStoredEmailLocal = setStoredEmail
export const clearStoredLocal = clearStoredEmail
export const getStoredEmailLocal = getStoredEmail

type LeagueCheckResult =
  | { ok: true; daily: { status?: string; alreadyPlayed?: boolean; playDate?: string } }
  | { ok: false; reason: "not_allowlisted" | "unreachable" | "no_game"; status?: string }

/** Chequea el juego del día con la sesión del tracker (el mail ya no viaja). */
export function verifyLeagueEmail(): Promise<LeagueCheckResult> {
  return fetch(`/api/wordle/daily-word`)
    .then(async (res) => {
      if (!res.ok) {
        if (res.status === 403) return { ok: false as const, reason: "not_allowlisted" as const }
        return { ok: false as const, reason: "unreachable" as const }
      }
      const daily = (await res.json()) as { status?: string; alreadyPlayed?: boolean; playDate?: string }
      if (daily?.status !== "ok") return { ok: false as const, reason: "no_game" as const, status: daily?.status }
      return { ok: true as const, daily }
    })
    .catch(() => ({ ok: false as const, reason: "unreachable" as const }))
}

const Welcome: React.FC<{ email?: string }> = ({ email }) => {
  const { isPlaying, startPlaying, toggleInstructionModal } = useApp()
  const { wordLength, guessesAllowed } = useGame()
  const [stateEmail, setStateEmail] = React.useState(getStoredEmail())
  const [error, setError] = React.useState("")
  const [checking, setChecking] = React.useState(false)
  const [mode, setMode] = React.useState<"auto" | "manual">(() => (getStoredEmail() ? "auto" : "manual"))
  const autoTried = React.useRef(false)

  React.useEffect(() => {
    if (!email) return
    // Seteo por timer: este effect nunca llama setState sincrónicamente.
    const t = window.setTimeout(() => {
      setStoredEmail(email)
      setStateEmail(email)
      setMode("auto")
    }, 0)
    return () => window.clearTimeout(t)
  }, [email])

  const enterGame = (clean: string) => {
    setStoredEmail(clean)
    if (!localStorage.getItem("league-seen-tutorial")) {
      localStorage.setItem("league-seen-tutorial", "1")
      startPlaying()
      toggleInstructionModal()
      return
    }
    startPlaying()
  }

  React.useEffect(() => {
    if (mode !== "auto" || autoTried.current) return
    autoTried.current = true
    // La página ya resolvió sesión + estado del día server-side: no hay que
    // volver a pedir `/api/wordle/daily-word` al montar (era un viaje extra de
    // ~7 queries por jugador). Solo se verifica si no vino el email del server.
    if (email) {
      const t = window.setTimeout(() => enterGame(email), 0)
      return () => window.clearTimeout(t)
    }
    const stored = getStoredEmail()
    // Seteos por timer (nunca sincrónicos dentro del effect).
    const t = window.setTimeout(() => {
      if (stored) setChecking(true)
      else setMode("manual")
    }, 0)
    if (!stored) return () => window.clearTimeout(t)
    verifyLeagueEmail().then((v) => {
      setChecking(false)
      if (v.ok) enterGame(stored)
      else {
        setMode("manual")
        setError(v.reason === "not_allowlisted" ? "Ese mail ya no está en la lista de la célula." : "No se pudo conectar. Revisá que `npm run dev` esté corriendo.")
      }
    })
  }, [mode, email])

  const useAnotherEmail = () => {
    clearStoredEmail()
    setStateEmail("")
    setError("")
    setMode("manual")
  }

  const handlePlay = async () => {
    if (checking) return
    const clean = stateEmail.trim().toLowerCase()
    if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(clean)) {
      setError("Ingresá tu correo de la empresa para jugar.")
      return
    }
    setChecking(true)
    setError("")
    const v = await verifyLeagueEmail()
    setChecking(false)
    if (!v.ok) {
      if (v.reason === "not_allowlisted") setError("Ese mail no está en la lista de la célula.")
      else if (v.reason === "no_game") setError(v.status === "paused_weekend" ? "Hoy no hay juego: la liga sigue el lunes." : v.status === "paused_holiday" ? "Hoy no hay juego: feriado." : "La liga todavía no empezó o ya terminó.")
      else setError("No se pudo conectar. Revisá que `npm run dev` esté corriendo.")
      return
    }
    enterGame(clean)
  }

  if (isPlaying) return null

  return (
    <div className="font-franklin h-dvh overflow-y-auto bg-[#e3e3e1] text-black dark:bg-neutral-900 dark:text-white">
      <div className="flex min-h-full flex-col items-center justify-center px-6 py-8 text-center sm:px-10">
            <h1 className="font-karnak-condensed mb-3 text-3xl sm:text-4xl md:text-5xl">Wordle Kelsoft Matcheador</h1>
            <div className="font-karnak mb-7 text-xl sm:text-2xl md:max-w-xs md:text-3xl lg:max-w-sm lg:text-4xl">
              Tenés {guessesAllowed} intentos para adivinar la{" "}
              <span className="whitespace-nowrap">palabra de {wordLength} letras</span>.
            </div>
            {mode === "auto" ? (
              <div className="mb-6 flex w-full flex-col items-center justify-center gap-y-2">
                <p className="text-lg font-semibold">{checking ? `Entrando como ${stateEmail}…` : "Entrando…"}</p>
                {error ? <p className="text-sm font-semibold text-red-700">{error}</p> : null}
                <button onClick={useAnotherEmail} className="cursor-pointer text-sm font-semibold underline opacity-70 hover:opacity-100">Usar otro mail</button>
              </div>
            ) : (
              <>
                <div className="mb-6 flex w-full flex-col items-center justify-center gap-y-2">
                  <input type="email" value={stateEmail} onChange={(e) => setStateEmail(e.target.value)} placeholder="tu@empresa.com (liga interna)" className="w-full max-w-xs rounded border border-black/30 bg-white px-3 py-2 text-center text-black" />
                  {error ? <p className="text-sm font-semibold text-red-700">{error}</p> : null}
                </div>
                <div className="mb-6 flex w-full flex-col-reverse items-center justify-center gap-y-2 md:flex-row md:gap-x-5">
                  <Button size="lg" className="border border-black! bg-transparent! text-black! dark:border-white! dark:text-white!" onClick={() => {}} >Cómo jugar</Button>
                  <Button size="lg" className="bg-black! text-white! dark:bg-white! dark:text-black!" onClick={handlePlay}>
                    {checking ? "Verificando…" : "Jugar"}
                  </Button>
                </div>
              </>
            )}
            <div className="text-sm font-semibold">{format(new Date(), "d 'de' MMMM 'de' yyyy", { locale: es })}</div>
          </div>
  </div>
  )
}

export default Welcome