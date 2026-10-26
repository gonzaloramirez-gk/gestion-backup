"use client"

import type { DayState } from "@/lib/wordle/service"
import { AppProvider, useApp } from "./AppContext"
import { ToastProvider } from "./GameProvider"
import { GameProvider } from "./GameProvider"
import { useGame } from "./GameContext"
import Header from "./Header"
import Game from "./Game"
import Welcome from "./Welcome"
import InstructionModal from "./InstructionModal"
import DayEnd from "./DayEnd"
import RankingModal from "./RankingModal"
import FinalPodium from "./FinalPodium"
import { screenForPlayState, statusMessageFor } from "./screen"
import React from "react"

export default function WordleApp({ initial, email }: { initial: DayState; email?: string }) {
  React.useEffect(() => {
    if (email) localStorage.setItem("league-email", email.toLowerCase())
  }, [email])

  return (
    <AppProvider>
      <ToastProvider>
        <GameProvider
          initialGuesses={initial.guesses}
          initialTiles={initial.tiles}
          initialKeyStatus={initial.keyStatus}
          initialStatus={initial.alreadyPlayed ? (initial.won ? "WIN" : "LOSE") : "IN_PROGRESS"}
          initialPlayDate={initial.playDate}
          wordLength={initial.wordLength}
          guessesAllowed={initial.guessesAllowed}
        >
          <WordleShell initial={initial} email={email} />
        </GameProvider>
      </ToastProvider>
    </AppProvider>
  )
}

function WordleShell({ initial, email }: { initial: DayState; email?: string }) {
  const app = useApp()
  const game = useGame()
  const { startNewGame, gameStatus, loadProgress } = game
  const [daily] = React.useState<DayState | null>(initial)
  const [ended, setEnded] = React.useState(initial.alreadyPlayed ?? false)

  React.useEffect(() => {
    app.startPlaying()
    if (initial.status !== "ok" || initial.alreadyPlayed) return
    startNewGame(initial.playDate)
    if (initial.guesses && initial.guesses.length > 0) loadProgress(initial.guesses, initial.tiles, initial.keyStatus || {})
  }, [])

  React.useEffect(() => {
    if (gameStatus === "IN_PROGRESS") return
    if (gameStatus === "WIN") {
      import("canvas-confetti")
        .then(({ default: fire }) => {
          fire({ particleCount: 150, spread: 75, origin: { y: 0.6 } })
          setTimeout(() => fire({ particleCount: 60, angle: 60, spread: 60, origin: { x: 0 } }), 400)
          setTimeout(() => fire({ particleCount: 60, angle: 120, spread: 60, origin: { x: 1 } }), 700)
        })
        .catch(() => {})
    }
    const t = setTimeout(() => setEnded(true), 2600)
    return () => clearTimeout(t)
  }, [gameStatus])

  const won = daily?.alreadyPlayed ? Boolean(daily.won) : gameStatus === "WIN"
  const screen = daily
    ? screenForPlayState({ status: daily.status, ended, alreadyPlayed: daily.alreadyPlayed })
    : "message"

  return (
    <div className="wordle-root absolute top-0 left-0 h-dvh w-full">
      <Welcome email={email} />
      {app.isPlaying && (
        <div className="font-franklin flex h-full max-h-dvh flex-col bg-white p-0 transition dark:bg-neutral-950">
          <Header />
          {daily?.playDate && screen !== "message" ? (
            screen === "podium" ? (
              <>
                <FinalPodium />
                <RankingModal />
              </>
            ) : screen === "day-end" ? (
              <>
                <DayEnd won={won} playDate={daily.playDate} />
                <RankingModal />
              </>
            ) : (
              <>
                <Game initialHintUsed={initial.hintUsed} />
                <RankingModal />
              </>
            )
          ) : (
            <p className="mx-auto px-6 py-10 text-center text-sm font-semibold">
              {statusMessageFor(daily?.status ?? "")}
            </p>
          )}
        </div>
      )}
      <InstructionModal />
    </div>
  )
}