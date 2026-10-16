import { TileState } from "./GameContext"
import { cn } from "@/lib/utils"
import React, { useMemo } from "react"
import styles from "./Game.module.css"
import KeyTile from "./KeyTile"

interface RowTileProps {
  word: string
  /** Columnas del tablero (regla vigente de la jornada). */
  wordLength: number
  evaluations: TileState[] | null
  tileSize?: number
  isTbd?: boolean
  isWinRow?: boolean
  shakeN?: number
  revealCount?: number
}

const RowTile: React.FC<RowTileProps> = ({ word, wordLength, evaluations, tileSize, isTbd = false, isWinRow = false, shakeN = 0, revealCount = 0 }) => {
  const wordFilledArr = useMemo(() => {
    const wordArr = word.split("")
    return [...wordArr, ...Array.from({ length: Math.max(0, wordLength - wordArr.length) }).map(() => "")]
  }, [word, wordLength])

  return (
    <div
      key={shakeN}
      className={cn("grid gap-1 [perspective:600px]", { [styles.rowShake]: shakeN > 0 })}
      style={{ gridTemplateColumns: `repeat(${wordLength}, minmax(0, 1fr))` }}
    >
      {wordFilledArr.map((letter, index) => (
        <KeyTile
          key={`${letter}-${index}`}
          letter={letter}
          state={isTbd && letter && revealCount === 0 ? "tbd" : evaluations?.[index]}
          size={tileSize}
          celebrate={isWinRow}
          revealed={index < revealCount}
          style={isWinRow ? { animationDelay: `${index * 100}ms` } : undefined}
        />
      ))}
    </div>
  )
}

export default React.memo(RowTile)