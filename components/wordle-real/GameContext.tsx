"use client"

import { createContext } from "react"

export const GameStatus = {
  IN_PROGRESS: "IN_PROGRESS" as const,
  WIN: "WIN" as const,
  LOSE: "LOSE" as const,
}
export type GameStatus = (typeof GameStatus)[keyof typeof GameStatus]
export type TileState = "empty" | "tbd" | "correct" | "present" | "absent"

interface GameContextValue {
  boardGuesses: string[]
  evaluations: (TileState[] | null)[]
  keyStatus: Record<string, TileState>
  gameStatus: GameStatus
  rowIndex: number
  playDate: string
  reveal: { row: number; count: number } | null
  revealing: boolean
  /** Reglas vigentes de la liga (tablero N×M) — llegan del DayState del server. */
  wordLength: number
  guessesAllowed: number
  submitGuess: (guess: string) => Promise<{ ok: boolean }>
  loadProgress: (guesses: string[], tiles: TileState[][], ks: Record<string, TileState>) => void
  startNewGame: (date: string) => void
}

import * as React from "react"
const GameContext = createContext<GameContextValue | null>(null)
export default GameContext
export function useGame() {
  const ctx = React.useContext(GameContext)
  if (!ctx) throw new Error("GameContext missing")
  return ctx
}