import { useApp } from "./AppContext"
import { cn } from "@/lib/utils"
import { FLIP_HALF_MS } from "./settings"
import React, { useEffect, useState } from "react"
import styles from "./KeyTile.module.css"

interface KeyTileProps extends React.HTMLAttributes<HTMLDivElement> {
  letter?: string
  state?: string
  size?: number
  celebrate?: boolean
  revealed?: boolean
}

const isColored = (s: string) => s === "correct" || s === "present" || s === "absent"

const KeyTile: React.FC<KeyTileProps> = ({ letter = "", state = "empty", size, celebrate = false, revealed = false, className, style, ...others }) => {
  const { settings } = useApp()
  const { colorBlindMode } = settings

  const [display, setDisplay] = useState<string>(() => (revealed && isColored(state) ? state : isColored(state) ? "tbd" : state))
  const [animation, setAnimation] = useState("idle")

  useEffect(() => {
    let t1: number | undefined
    let t2: number | undefined
    if (celebrate) {
      setAnimation("win")
      t1 = window.setTimeout(() => setAnimation("idle"), 1600)
    } else if (revealed && isColored(state) && display !== state) {
      setAnimation("flip-in")
      t1 = window.setTimeout(() => {
        setDisplay(state)
        setAnimation("flip-out")
      }, FLIP_HALF_MS)
      t2 = window.setTimeout(() => setAnimation("idle"), FLIP_HALF_MS + 350)
    } else if (!revealed) {
      const base = isColored(state) ? "tbd" : state
      if (display !== base) setDisplay(base)
      if (state === "tbd") {
        setAnimation("pop")
        t1 = window.setTimeout(() => setAnimation("idle"), 250)
      }
    }
    return () => {
      window.clearTimeout(t1)
      window.clearTimeout(t2)
    }
  }, [state, celebrate, revealed])

  return (
    <div
      {...others}
      className={cn(
        styles.tile,
        "font-franklin inline-flex items-center justify-center align-middle text-4xl font-bold uppercase select-none",
        {
          "border-2 border-neutral-200 dark:border-neutral-700 dark:bg-neutral-950": display === "empty",
          "border-2 border-neutral-400 bg-white text-black": display === "tbd",
          "dark:border-neutral-600 dark:bg-neutral-950 dark:text-white": display === "tbd",
          "bg-green-500 text-white dark:bg-green-600": display === "correct",
          "bg-yellow-500 text-white dark:bg-yellow-600": display === "present",
          "bg-neutral-500 text-white dark:bg-neutral-700": display === "absent",
        },
        colorBlindMode && {
          "bg-orange-500!": display === "correct",
          "bg-blue-400!": display === "present",
        },
        className,
      )}
      data-letter={letter}
      data-state={display}
      data-animation={animation}
      style={{ ...style, width: size, height: size }}
    >
      {letter}
    </div>
  )
}

export default React.memo(KeyTile)