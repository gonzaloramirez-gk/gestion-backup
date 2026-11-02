"use client"

import { useApp } from "./AppContext"
import { useGame } from "./GameContext"
import { REVEAL_STEP_MS } from "./settings"
import KeyTile from "./KeyTile"
import React from "react"

const EXAMPLES = [
  { word: "plaza", index: 0, state: "correct", instruction: "está en la palabra y en la posición correcta." },
  { word: "luces", index: 1, state: "present", instruction: "está en la palabra pero en otra posición." },
  { word: "ruido", index: 3, state: "absent", instruction: "no está en la palabra." },
] as const

export default function InstructionModal() {
  const { instructionModalOpen, toggleInstructionModal } = useApp()
  const { wordLength, guessesAllowed } = useGame()
  const [revealedRows, setRevealedRows] = React.useState(0)
  // Puntos por intento de la regla vigente (proporcional: 1º=N … Nº=1).
  const perAttempt = Array.from({ length: guessesAllowed }, (_, i) => `${i + 1}º: ${guessesAllowed - i} ${guessesAllowed - i === 1 ? "pto" : "pts"}`)
  const scoreLines = [perAttempt.slice(0, 3), perAttempt.slice(3, 6), perAttempt.slice(6)].filter((chunk) => chunk.length > 0)
  React.useEffect(() => {
    // Reset/animate SIEMPRE por timer: este effect nunca llama setState
    // sincrónicamente (regla react-hooks: evita renders en cascada).
    const reset = window.setTimeout(() => setRevealedRows(0), 0)
    if (!instructionModalOpen) return () => window.clearTimeout(reset)
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      const all = window.setTimeout(() => setRevealedRows(EXAMPLES.length), 0)
      return () => {
        window.clearTimeout(reset)
        window.clearTimeout(all)
      }
    }
    const timers = EXAMPLES.map((_, row) =>
      window.setTimeout(() => setRevealedRows((c) => Math.max(c, row + 1)), 350 + row * REVEAL_STEP_MS)
    )
    return () => {
      window.clearTimeout(reset)
      timers.forEach((t) => window.clearTimeout(t))
    }
  }, [instructionModalOpen])

  return (
    <div className={instructionModalOpen ? "fixed inset-0 z-50 flex items-end justify-center p-0 sm:items-center sm:p-4" : "hidden"}>
      <div className="fixed inset-0 bg-black/50" onClick={toggleInstructionModal} />
      <div className="relative z-10 mb-0 w-full max-w-lg rounded-t-lg rounded-b-none border border-neutral-100 bg-white p-8 sm:mb-0 sm:rounded-b-lg dark:border-neutral-800 dark:bg-neutral-950 dark:text-white">
        <div className="relative mb-4 w-full">
          <h2 className="font-karnak-condensed text-center text-2xl font-bold">Cómo jugar</h2>
          <p className="mt-1 text-center text-sm">Adiviná la palabra en {guessesAllowed} intentos.</p>
          <button onClick={toggleInstructionModal} className="absolute top-0 right-0 cursor-pointer text-neutral-700 dark:text-neutral-200">✕</button>
        </div>
        <section className="flex flex-col text-left">
          <ul className="mb-4 list-disc pl-4 text-sm">
            <li>Cada intento tiene que ser una palabra válida de {wordLength} letras.</li>
            <li>El color de las letras muestra qué tan cerca estuviste.</li>
            <li>Hay una sola palabra por día y un solo juego por día.</li>
            <li>Podés pedir 1 pista: si la usás, la palabra solo vale 1 punto.</li>
            <li>La racha son días seguidos ganando; los fines de semana no la cortan.</li>
          </ul>
          <p className="font-bold">Ejemplos</p>
          {EXAMPLES.map(({ word, index, state, instruction }, row) => (
            <div key={word} className="mt-2 mb-5">
              <div className="flex flex-row gap-1">
                {word.toUpperCase().split("").map((letter, i) => (
                  <KeyTile key={`${letter}-${i}`} letter={letter} state={i === index ? state : "tbd"} size={32} className="text-2xl" revealed={revealedRows > row} />
                ))}
              </div>
              <div className="mt-1 text-sm">
                <b className="uppercase">{word[index]}</b> {instruction}
              </div>
            </div>
          ))}
          <div className="mb-4 text-sm">
            <p className="font-bold">Puntos de la liga</p>
            <ul className="mt-1">
              {scoreLines.map((chunk) => (
                <li key={chunk[0]}>{chunk.join(" · ")}</li>
              ))}
              <li>Si no la sacás: 0 pts. Menos intentos, más puntos.</li>
            </ul>
          </div>
          <p className="text-sm">Una palabra nueva cada día laborable a las 9:00. ¡Suerte, célula!</p>
        </section>
      </div>
    </div>
  )
}