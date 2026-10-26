"use client"

import { Button } from "@/components/ui/button"
import Modal from "./Modal"
import { useToast } from "./GameProvider"
import { cn } from "@/lib/utils"
import { useGame } from "./GameContext"
import React from "react"
import styles from "./Game.module.css"
import { revealCountForRow } from "./board"
import RowTile from "./RowTile"
import Keyboard from "./Keyboard"

export default function Game({ initialHintUsed = false }: { initialHintUsed?: boolean }) {
  const { boardGuesses, evaluations, rowIndex, gameStatus, playDate, submitGuess, reveal, revealing, wordLength, guessesAllowed } = useGame()
  const { addToast } = useToast()

  const boardRef = React.useRef<HTMLDivElement>(null)
  const submittingRef = React.useRef(false)
  const [boardSize, setBoardSize] = React.useState({ width: 0, height: 0 })
  const [currentGuess, setCurrentGuess] = React.useState("")
  const [hintOpen, setHintOpen] = React.useState(false)
  const [hintRevealOpen, setHintRevealOpen] = React.useState(false)
  const [hint, setHint] = React.useState<string | null>(null)
  const [hintLoading, setHintLoading] = React.useState(false)
  const [shake, setShake] = React.useState<{ row: number; n: number } | null>(null)

  React.useEffect(() => {
    const measure = () => {
      const el = boardRef.current
      if (!el) return
      const h = Math.min(Math.max(el.clientHeight - 8, 160), 420)
      const w = Math.min((h * wordLength) / guessesAllowed, Math.min(el.clientWidth - 20, 350))
      const width = Math.max(w, 140)
      setBoardSize({ width, height: (width * guessesAllowed) / wordLength })
    }
    measure()
    const el = boardRef.current
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null
    if (el && ro) ro.observe(el)
    window.addEventListener("resize", measure)
    return () => {
      ro?.disconnect()
      window.removeEventListener("resize", measure)
    }
  }, [wordLength, guessesAllowed])

  const onEnter = React.useCallback(async () => {
    if (submittingRef.current || revealing || gameStatus !== "IN_PROGRESS" || !currentGuess) return
    submittingRef.current = true
    try {
      const r = await submitGuess(currentGuess)
      if (r.ok) setCurrentGuess("")
      else setShake((s) => ({ row: rowIndex, n: (s?.n ?? 0) + 1 }))
    } finally {
      submittingRef.current = false
    }
  }, [submitGuess, currentGuess, gameStatus, rowIndex, revealing])

  const onAddChar = React.useCallback((char: string) => {
    if (revealing || gameStatus !== "IN_PROGRESS") return
    setCurrentGuess((curr) => (curr.length < wordLength ? `${curr}${char}` : curr))
  }, [gameStatus, revealing, wordLength])

  const onDelete = React.useCallback(() => {
    if (revealing || !currentGuess) return
    setCurrentGuess((curr) => curr.slice(0, -1))
  }, [currentGuess, revealing])

  const onHintClick = React.useCallback(() => {
    if (hint || gameStatus !== "IN_PROGRESS") return
    setHintOpen(true)
  }, [hint, gameStatus])

  React.useEffect(() => {
    const open = () => onHintClick()
    window.addEventListener("league:hint", open)
    return () => window.removeEventListener("league:hint", open)
  }, [onHintClick])

  React.useEffect(() => {
    if (hint) window.dispatchEvent(new CustomEvent("league:hint-used"))
  }, [hint])

  // Si la pista ya se usó (ej. recargó a mitad de partida), mostrarla sin avisar de nuevo.
  // Si no se usó (el caso normal), no se pide nada al server.
  React.useEffect(() => {
    if (!playDate || !initialHintUsed) return
    let cancelled = false
    fetch("/api/wordle/hint")
      .then((r) => (r.ok ? r.json() : null))
      .then((s: { used?: boolean; hint?: string | null } | null) => {
        if (!cancelled && s?.used && s.hint) setHint(s.hint)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [playDate, initialHintUsed])

  const boardData = React.useMemo(() => {
    if (gameStatus !== "IN_PROGRESS") return boardGuesses
    const data = [...boardGuesses]
    if (currentGuess) data[rowIndex] = currentGuess
    return data
  }, [boardGuesses, currentGuess, rowIndex, gameStatus])

  const onHintConfirm = async () => {
    setHintOpen(false)
    setHintLoading(true)
    try {
      const r = await fetch("/api/wordle/hint", { method: "POST" })
      const res = (await r.json().catch(() => null)) as { used?: boolean; hint?: string | null; error?: string } | null
      if (!r.ok) {
        addToast(res?.error === "no_hint_today" ? "Hoy no hay pista cargada" : "No se pudo traer la pista")
        return
      }
      if (res?.hint) {
        setHint(res.hint)
        setHintRevealOpen(true)
      }
    } catch {
      addToast("No se pudo conectar")
    } finally {
      setHintLoading(false)
    }
  }

  return (
    <main className={cn(styles.game, "mx-auto flex w-full grow flex-col", { [styles.shake]: gameStatus === "LOSE" })}>
      <div className="flex min-h-0 grow items-center justify-center overflow-hidden" ref={boardRef}>
        <div
          className={cn(styles.board, "grid gap-[5px] p-[10px]")}
          style={{
            width: boardSize.width,
            height: boardSize.height,
            gridTemplateRows: `repeat(${guessesAllowed}, minmax(0, 1fr))`,
          }}
        >
          {boardData.map((rowWord, rowNum) => (
            <RowTile
              key={rowNum}
              word={rowWord}
              wordLength={wordLength}
              evaluations={evaluations[rowNum]}
              isTbd={rowNum === rowIndex && gameStatus === "IN_PROGRESS"}
              isWinRow={gameStatus === "WIN" && rowNum === rowIndex - 1}
              shakeN={shake && shake.row === rowNum ? shake.n : 0}
              revealCount={revealCountForRow(rowNum, reveal, evaluations, wordLength)}
            />
          ))}
        </div>
      </div>
      {hint ? (
        <div className="flex justify-center px-4 pb-1">
          <button
            type="button"
            onClick={() => setHintRevealOpen(true)}
            title="Ver la pista de nuevo"
            className="flex max-w-md cursor-pointer items-center gap-2 rounded-full border border-amber-400/60 bg-amber-400/15 px-4 py-2 text-sm font-semibold text-amber-700 transition hover:scale-105 motion-reduce:transition-none dark:border-amber-500/50 dark:text-amber-300"
          >
            <span aria-hidden>💡</span>
            <span className="truncate">{hint}</span>
          </button>
        </div>
      ) : null}
      <Keyboard onAddChar={onAddChar} onDelete={onDelete} onEnter={onEnter} />
      <Modal isOpen={hintOpen} onClose={() => setHintOpen(false)} title="Usar pista" subTitle="Solo tenés 1 por día">
        <p className="text-sm">
          Si la usás, esta palabra solo vale <b>1 punto</b>, no importa en qué intento la saques. ¿La querés ver?
        </p>
        <div className="mt-5 flex flex-row justify-end gap-2">
          <Button className="bg-neutral-400! dark:bg-neutral-600!" onClick={() => setHintOpen(false)}>
            Cancelar
          </Button>
          <Button onClick={onHintConfirm}>{hintLoading ? "Buscando…" : "Ver pista"}</Button>
        </div>
      </Modal>

      <Modal isOpen={hintRevealOpen} onClose={() => setHintRevealOpen(false)} title="💡 Tu pista de hoy">
        <div className="flex flex-col items-center gap-4 py-2 text-center">
          <p className="font-karnak-condensed text-2xl font-bold motion-safe:animate-in motion-safe:zoom-in-95 motion-safe:duration-200 sm:text-3xl">
            {hint ?? ""}
          </p>
          <p className="text-xs opacity-70">Ojo: si ganás usando la pista, la palabra vale 1 punto.</p>
          <Button className="bg-neutral-400! dark:bg-neutral-600!" onClick={() => setHintRevealOpen(false)}>
            ¡Dale!
          </Button>
        </div>
      </Modal>
    </main>
  )
}