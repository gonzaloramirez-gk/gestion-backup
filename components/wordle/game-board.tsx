"use client"

import { useCallback, useEffect, useState } from "react"

import type { DayState } from "@/lib/wordle/service"

const ROWS = 6
const COLS = 5

const KEY_ROWS = [
  ["Q", "W", "E", "R", "T", "Y", "U", "I", "O", "P"],
  ["A", "S", "D", "F", "G", "H", "J", "K", "L", "Ñ"],
  ["ENTER", "Z", "X", "C", "V", "B", "N", "M", "⌫"],
]

const TILE_BG: Record<string, string> = {
  correct: "bg-emerald-500/90 border-emerald-500 text-white",
  present: "bg-amber-500/90 border-amber-500 text-white",
  absent: "bg-foreground/15 border-foreground/15 text-foreground/60",
}

function tileClass(state: string | undefined, filled: boolean): string {
  const base = "flex size-14 items-center justify-center rounded-lg border-2 text-2xl font-bold uppercase sm:size-16"
  if (state) return `${base} ${TILE_BG[state]}`
  if (filled) return `${base} border-foreground/40 text-foreground`
  return `${base} border-foreground/15 text-transparent`
}

export function GameBoard({ initial }: { initial: DayState | null }) {
  const [guesses, setGuesses] = useState<string[]>(initial?.guesses ?? [])
  const [tiles, setTiles] = useState(initial?.tiles ?? [])
  const [keyStatus, setKeyStatus] = useState<Record<string, string>>(initial?.keyStatus ?? {})
  const [status, setStatus] = useState<string>(initial?.alreadyPlayed ? "DONE" : "IN_PROGRESS")
  const [won, setWon] = useState(initial?.won ?? false)
  const [score, setScore] = useState(initial?.score ?? 0)
  const [current, setCurrent] = useState("")
  const [message, setMessage] = useState<string | null>(null)

  const finished = status === "DONE" || initial?.status !== "ok"

  const submit = useCallback(
    async (word: string) => {
      if (word.length !== COLS) return
      setCurrent("")
      setMessage(null)
      try {
        const res = await fetch("/api/wordle/guess", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ guess: word }),
        })
        const data = await res.json()
        if (!res.ok) {
          const detail = data?.detail ? ` — ${data.detail}` : ""
          setMessage(
            data?.error === "invalid_word"
              ? "No está en el diccionario"
              : data?.error === "already_played"
                ? "Ya jugaste hoy"
                : data?.error === "no_game"
                  ? "No hay palabra para hoy todavía"
                  : `Error ${res.status}${detail}`,
          )
          return
        }
        setGuesses(data.guesses ?? [])
        setTiles((prev) => [...prev, data.tiles])
        setKeyStatus(data.keyStatus ?? {})
        if (data.status === "WIN") {
          setStatus("DONE")
          setWon(true)
          setScore(data.score)
          setMessage(`¡Ganaste! +${data.score} puntos`)
        } else if (data.status === "LOSE") {
          setStatus("DONE")
          setMessage(`Sin suerte. Era ${data.solution}`)
        } else {
          setMessage(null)
        }
      } catch (err) {
        setMessage("No se pudo enviar el intento")
        console.error("[wordle] guess falló:", err)
      }
    },
    [],
  )

  const onKey = useCallback(
    (key: string) => {
      if (finished) return
      if (key === "ENTER") {
        void submit(current)
      } else if (key === "⌫") {
        setCurrent((c) => c.slice(0, -1))
      } else if (/^[A-ZÑ]$/.test(key) && current.length < COLS) {
        setCurrent((c) => c + key)
      }
    },
    [current, finished, submit],
  )

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Enter") onKey("ENTER")
      else if (e.key === "Backspace") onKey("⌫")
      else if (/^[a-zA-ZñÑ]$/.test(e.key)) onKey(e.key.toUpperCase())
    }
    window.addEventListener("keydown", handler)
    return () => window.removeEventListener("keydown", handler)
  }, [onKey])

  // filas: guesses ya jugados + la fila en curso con `current`
  const displayRow = current.toUpperCase().padEnd(COLS, " ")

  if (initial && initial.status !== "ok") {
    return (
      <div className="rounded-3xl border border-white/10 bg-white/[0.03] p-8 text-center">
        <p className="text-sm text-muted-foreground">
          {initial.status === "paused_weekend"
            ? "Finde: la liga descansa. Volvé el lunes."
            : initial.status === "paused_holiday"
              ? "Feriado: la liga descansa. Volvemos el próximo día hábil."
              : initial.status === "no_word"
                ? "Todavía no hay palabra cargada para hoy."
                : initial.status === "finished"
                  ? "Se terminaron las palabras de esta liga."
                  : "La liga todavía no arrancó."}
        </p>
      </div>
    )
  }

  return (
    <div className="flex flex-col items-center gap-6">
      {message ? (
        <p className="rounded-full bg-foreground/5 px-4 py-1.5 text-sm font-medium text-foreground">{message}</p>
      ) : null}

      {/* Grid */}
      <div className="grid grid-rows-6 gap-1.5">
        {Array.from({ length: ROWS }).map((_, r) => {
          const isCurrent = r === guesses.length && !finished
          const word = isCurrent ? displayRow : (guesses[r] ?? "").padEnd(COLS, " ")
          const rowTiles = tiles[r]
          return (
            <div key={r} className="grid grid-cols-5 gap-1.5">
              {Array.from({ length: COLS }).map((_, c) => (
                <div
                  key={c}
                  style={rowTiles?.[c] ? { animationDelay: `${c * 120}ms` } : undefined}
                  className={`${tileClass(rowTiles?.[c], word[c] !== " ")} ${
                    rowTiles?.[c] ? "animate-in zoom-in duration-300" : ""
                  }`}
                >
                  {word[c] !== " " ? word[c] : ""}
                </div>
              ))}
            </div>
          )
        })}
      </div>

      {finished ? (
        <div className="text-center text-sm text-muted-foreground">
          {won ? `Ganaste con ${score} puntos.` : "Volvé mañana con una palabra nueva."}
        </div>
      ) : null}

      {/* Teclado */}
      <div className="flex flex-col items-center gap-1.5">
        {KEY_ROWS.map((row, i) => (
          <div key={i} className="flex gap-1.5">
            {row.map((k) => {
              const st = keyStatus[k]
              const wide = k === "ENTER" || k === "⌫"
              return (
                <button
                  key={k}
                  onClick={() => onKey(k)}
                  disabled={finished}
                  className={`h-12 cursor-pointer rounded-lg text-sm font-semibold uppercase transition-colors disabled:cursor-not-allowed ${
                    wide ? "px-3 text-xs" : "w-9 sm:w-10"
                  } ${
                    st === "correct"
                      ? "bg-emerald-500/90 text-white"
                      : st === "present"
                        ? "bg-amber-500/90 text-white"
                        : st === "absent"
                          ? "bg-foreground/15 text-foreground/50"
                          : "bg-foreground/10 text-foreground hover:bg-foreground/20"
                  }`}
                >
                  {k}
                </button>
              )
            })}
          </div>
        ))}
      </div>
    </div>
  )
}
