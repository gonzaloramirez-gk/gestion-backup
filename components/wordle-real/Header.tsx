"use client"

import { useApp } from "./AppContext"
import { useGame } from "./GameContext"
import { cn } from "@/lib/utils"
import { ArrowLeft, Lightbulb, Moon, Sun, HelpCircle as Question } from "lucide-react"
import Link from "next/link"
import React from "react"

const Header: React.FC = () => {
  const { settings, toggleInstructionModal, toggleSettings } = useApp()
  const { gameStatus } = useGame()
  const [hintUsed, setHintUsed] = React.useState(false)
  React.useEffect(() => {
    const mark = () => setHintUsed(true)
    window.addEventListener("league:hint-used", mark)
    return () => window.removeEventListener("league:hint-used", mark)
  }, [])
  return (
    <header className={cn("flex h-10 shrink-0 flex-row flex-nowrap items-center justify-between gap-2 border-b px-4 sm:h-16 transition dark:border-b-neutral-700 dark:text-white")}>
      <div className="flex h-full flex-row items-center justify-start md:w-1/3">
        <Link
          href="/mis-tareas"
          aria-label="Volver a Mis tareas"
          className="inline-flex h-full cursor-pointer items-center gap-1.5 px-3 text-sm font-semibold hover:bg-neutral-700"
        >
          <ArrowLeft size={20} className="sm:h-6 sm:w-6" />
          <span className="hidden sm:inline">Mis tareas</span>
        </Link>
      </div>
      <h1 className={cn("min-w-0 grow truncate text-left text-lg font-bold sm:text-xl md:text-center md:text-2xl")}>Wordle Kelsoft Matcheador</h1>
      <div className="flex h-full flex-row items-center justify-end md:w-1/3">
        {gameStatus === "IN_PROGRESS" && (
          <button className="h-full cursor-pointer px-3 hover:bg-neutral-700" onClick={() => window.dispatchEvent(new CustomEvent("league:hint"))} aria-label="Pedir pista">
            <span className="relative inline-flex">
              <Lightbulb size={24} className="sm:h-8 sm:w-8" />
              {!hintUsed && (
                <span className="absolute -top-1 -right-1 flex h-3 w-3">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-400 opacity-75" />
                  <span className="relative inline-flex h-3 w-3 rounded-full bg-amber-500 ring-2 ring-white dark:ring-black" />
                </span>
              )}
            </span>
          </button>
        )}
        <button className="h-full cursor-pointer px-3 hover:bg-neutral-700" onClick={() => toggleSettings("darkMode")} aria-label={settings.darkMode ? "Pasar a tema claro" : "Pasar a tema oscuro"}>
          {settings.darkMode ? <Sun size={24} className="sm:h-8 sm:w-8" /> : <Moon size={24} className="sm:h-8 sm:w-8" />}
        </button>
        <button className="h-full cursor-pointer px-3 hover:bg-neutral-700" onClick={toggleInstructionModal} aria-label="Cómo jugar">
          <Question size={24} className="sm:h-8 sm:w-8" />
        </button>
      </div>
    </header>
  )
}
export default Header