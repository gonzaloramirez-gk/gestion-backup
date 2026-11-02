"use client"

import { useGame } from "./GameContext"
import { cn } from "@/lib/utils"
import React from "react"

interface KeyboardProps {
  onAddChar: (letter: string) => void
  onEnter: () => void
  onDelete: () => void
}

const KEY_ROWS = [["Q", "W", "E", "R", "T", "Y", "U", "I", "O", "P"], ["A", "S", "D", "F", "G", "H", "J", "K", "L"], ["Z", "X", "C", "V", "B", "N", "M"]] as const

function Key({ letter, state, onClick, className = "" }: { letter?: string; state?: string; onClick?: (v: string) => void; className?: string }) {
  const dark = "bg-neutral-200 text-black dark:bg-neutral-500 dark:text-white"
  const colored =
    state === "correct"
      ? "bg-green-500 text-white dark:bg-green-600"
      : state === "present"
        ? "bg-yellow-500 text-white dark:bg-yellow-600"
        : state === "absent"
          ? "bg-neutral-500 text-white dark:bg-neutral-700"
          : dark
  return letter && onClick ? (
    <button
      className={cn("mr-[6px] flex h-12 items-center justify-center rounded-sm text-lg font-bold uppercase select-none last-of-type:m-0 hover:opacity-90 sm:h-[58px] sm:text-xl", className, `flex-1 ${colored}`)}
      onClick={() => onClick(letter)}
    >
      {letter === "Backspace" ? "⌫" : letter === "Enter" ? "Enter" : letter}
    </button>
  ) : (
    <div className={cn(className, "flex-[0.5]")} />
  )
}

const Keyboard: React.FC<KeyboardProps> = ({ onAddChar, onEnter, onDelete }) => {
  const { keyStatus } = useGame()

  const onClick = React.useCallback((value: string) => {
    if (value === "Enter") onEnter()
    else if (value === "Backspace") onDelete()
    else onAddChar(value)
  }, [onEnter, onDelete, onAddChar])

  React.useEffect(() => {
    const listener = (e: KeyboardEvent) => {
      if (e.code === "Enter") onEnter()
      else if (e.code === "Backspace") onDelete()
      else {
        const key = e.key.toUpperCase()
        if (key.length === 1 && key >= "A" && key <= "Z") onAddChar(key)
      }
    }
    window.addEventListener("keyup", listener)
    return () => window.removeEventListener("keyup", listener)
  }, [onEnter, onDelete, onAddChar])

  return (
    <div className="keyboard mx-2 select-none">
      <div className="mx-auto mb-2 flex w-full">
        {KEY_ROWS[0].map((k) => (
          <Key key={k} letter={k} state={keyStatus[k]} onClick={onClick} />
        ))}
      </div>
      <div className="mx-auto mb-2 flex w-full">
        <Key className="half" />
        {KEY_ROWS[1].map((k) => (
          <Key key={k} letter={k} state={keyStatus[k]} onClick={onClick} />
        ))}
        <Key className="half" />
      </div>
      <div className="mx-auto mb-2 flex w-full">
        <Key letter="Enter" onClick={onClick} className="flex-[1.5] text-xs" />
        {KEY_ROWS[2].map((k) => (
          <Key key={k} letter={k} state={keyStatus[k]} onClick={onClick} />
        ))}
        <Key letter="Backspace" onClick={onClick} className="flex-[1.5] text-xs" />
      </div>
    </div>
  )
}

export default React.memo(Keyboard)