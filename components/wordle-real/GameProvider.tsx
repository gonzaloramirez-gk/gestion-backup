"use client"

import { GUESS_CHANCES, FLIP_HALF_MS, REVEAL_STEP_MS, WORD_LENGTH } from "./settings"
import { useState, useRef, useMemo, useEffect, useCallback } from "react"
import GameContext from "./GameContext"
import type { GameStatus, TileState } from "./GameContext"
import * as React from "react"

interface ToastItem { id: number; text: string }
const ToastCtx = React.createContext<{ addToast: (t: string) => void } | null>(null)
export function useToast() {
  const ctx = React.useContext(ToastCtx)
  if (!ctx) return { addToast: () => {} }
  return ctx
}

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = React.useState<ToastItem[]>([])
  const addToast = React.useCallback((t: string) => {
    const id = Date.now()
    setToasts((c) => [...c, { id, text: t }])
    setTimeout(() => setToasts((c) => c.filter((x) => x.id !== id)), 2200)
  }, [])
  return (
    <ToastCtx.Provider value={{ addToast }}>
      {children}
      <div className="pointer-events-none fixed top-4 left-1/2 z-50 -translate-x-1/2 space-y-2">
        {toasts.map((t) => (
          <div key={t.id} className="rounded bg-black/80 px-4 py-2 text-sm font-semibold text-white shadow">{t.text}</div>
        ))}
      </div>
    </ToastCtx.Provider>
  )
}

/** Respuesta del POST /api/wordle/guess (contrato del service). */
type GuessApiResponse = {
  tiles?: TileState[]
  keyStatus?: Record<string, TileState>
  status?: GameStatus
  attemptsUsed?: number
  solution?: string
  error?: string
}

export interface GameProviderProps {
  children: React.ReactNode
  initialGuesses?: string[]
  initialTiles?: TileState[][]
  initialKeyStatus?: Record<string, TileState>
  initialStatus?: GameStatus
  initialPlayDate?: string
  /** Reglas de la liga (default = 5/6 histórico, igual que el clon). */
  wordLength?: number
  guessesAllowed?: number
}
const GameProvider: React.FC<GameProviderProps> = ({
  children,
  initialGuesses,
  initialTiles,
  initialKeyStatus,
  initialStatus,
  initialPlayDate,
  wordLength = WORD_LENGTH,
  guessesAllowed = GUESS_CHANCES,
}) => {
  const { addToast } = useToast()
  const [boardGuesses, setBoardGuesses] = useState<string[]>(initialGuesses && initialGuesses.length ? [...initialGuesses, ...Array(Math.max(0, guessesAllowed - initialGuesses.length)).fill("")] : Array(guessesAllowed).fill(""))
  const [evaluations, setEvaluations] = useState<(TileState[] | null)[]>(initialTiles && initialTiles.length ? [...initialTiles, ...Array(Math.max(0, guessesAllowed - initialTiles.length)).fill(null)] : Array(guessesAllowed).fill(null))
  const [keyStatus, setKeyStatus] = useState<Record<string, TileState>>(initialKeyStatus ?? {})
  const [gameStatus, setGameStatus] = useState<GameStatus>(initialStatus ?? "IN_PROGRESS")
  const [rowIndex, setRowIndex] = useState(initialGuesses?.length ?? 0)
  const [playDate, setPlayDate] = useState(initialPlayDate ?? "")
  const [reveal, setReveal] = useState<{ row: number; count: number } | null>(null)
  const timers = useRef<number[]>([])
  const clearTimers = () => {
    timers.current.forEach((t) => window.clearTimeout(t))
    timers.current = []
  }
  useEffect(() => () => clearTimers(), [])

  const submitGuess = useCallback(async (guess: string) => {
    if (gameStatus !== "IN_PROGRESS" || !playDate || reveal) return { ok: false }
    const upper = guess.toUpperCase()
    let http = 0
    let data: GuessApiResponse | undefined
    try {
      const r = await fetch("/api/wordle/guess", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ guess: upper }),
      })
      http = r.status
      data = await r.json().catch(() => undefined)
    } catch {
      addToast("No se pudo conectar")
      return { ok: false }
    }
    if (http === 409) return { ok: false }
    if (http !== 200 || !data?.tiles) {
      if (data?.error) addToast(data.error === "invalid_word" ? "No está en el diccionario" : data.error)
      else addToast("Intento inválido")
      return { ok: false }
    }

    const idx = (data.attemptsUsed ?? 0) - 1
    const tiles = data.tiles as TileState[]
    const reducedMotion = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches

    setBoardGuesses((curr) => {
      const board = [...curr]
      board[idx] = upper
      return board
    })
    setEvaluations((curr) => {
      const ev = [...curr]
      ev[idx] = tiles
      return ev
    })

    const finalize = () => {
      setKeyStatus(data.keyStatus ?? {})
      setRowIndex(data.attemptsUsed ?? 0)
      setGameStatus(data.status ?? "IN_PROGRESS")
      setReveal(null)
      if (data.status === "WIN") addToast("¡Muy bien!")
      if (data.status === "LOSE" && data.solution) addToast(data.solution)
    }

    if (reducedMotion) {
      finalize()
      return { ok: true }
    }

    setReveal({ row: idx, count: 0 })
    for (let k = 1; k <= tiles.length; k++) {
      timers.current.push(window.setTimeout(() => setReveal({ row: idx, count: k }), (k - 1) * REVEAL_STEP_MS))
    }
    timers.current.push(window.setTimeout(finalize, (tiles.length - 1) * REVEAL_STEP_MS + 2 * FLIP_HALF_MS + 50))
    return { ok: true }
  }, [gameStatus, playDate, addToast, reveal])

  const loadProgress = useCallback((guesses: string[], tiles: TileState[][], ks: Record<string, TileState>) => {
    clearTimers()
    const board = Array<string>(guessesAllowed).fill("")
    const ev = Array<TileState[] | null>(guessesAllowed).fill(null)
    guesses.forEach((g, i) => {
      board[i] = g
      ev[i] = tiles[i] ?? null
    })
    setBoardGuesses(board)
    setEvaluations(ev)
    setKeyStatus(ks ?? {})
    setRowIndex(guesses.length)
    setGameStatus("IN_PROGRESS")
    setReveal(null)
  }, [guessesAllowed])

  const startNewGame = useCallback((date: string) => {
    clearTimers()
    setGameStatus("IN_PROGRESS")
    setBoardGuesses(Array(guessesAllowed).fill(""))
    setEvaluations(Array(guessesAllowed).fill(null))
    setKeyStatus({})
    setRowIndex(0)
    setPlayDate(date)
    setReveal(null)
  }, [guessesAllowed])

  const contextValue = useMemo(() => ({
    boardGuesses, evaluations, keyStatus, gameStatus, rowIndex, playDate, reveal, revealing: reveal !== null,
    wordLength, guessesAllowed,
    submitGuess, loadProgress, startNewGame,
  }), [boardGuesses, evaluations, keyStatus, gameStatus, rowIndex, playDate, reveal, wordLength, guessesAllowed, submitGuess, loadProgress, startNewGame])

  return <GameContext.Provider value={contextValue}>{children}</GameContext.Provider>
}

export default GameProvider
export { GameProvider }