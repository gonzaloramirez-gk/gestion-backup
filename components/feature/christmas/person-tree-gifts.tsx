"use client"

import { useEffect, useRef, useState } from "react"

import { cn } from "@/lib/utils"

import { PHRASES, fireConfetti } from "./floating-supervisor-assets"
import styles from "./floating-supervisor-assets.module.css"

const GIFTS = [
  {
    id: "wrapped-gift",
    src: "/christmas/wrapped-gift.png",
    alt: "Regalo clásico",
    width: 52,
    height: 57,
    tilt: -4,
    delay: 0,
    duration: 7,
  },
  {
    id: "kelsoft-gift",
    src: "/christmas/kelsoft-gift.png",
    alt: "Regalo Kelsoft",
    width: 46,
    height: 62,
    tilt: 5,
    delay: 1.3,
    duration: 7.8,
  },
] as const

function pickPhrase(last: string): string {
  const candidates = PHRASES.filter((phrase) => phrase !== last)
  return candidates[Math.floor(Math.random() * candidates.length)]
}

type GiftEgg = {
  id: string
  phrase: string
  left: number
  top: number
  key: number
}

/**
 * The two gifts only, tucked side by side at the base of the Christmas tree
 * in the bottom-left corner of the person area. They float gently and keep
 * the easter egg: click one and it pops with confetti rockets and a random
 * Christmas phrase.
 *
 * Hidden below lg, where the tree itself is hidden.
 */
export function PersonTreeGifts() {
  const [egg, setEgg] = useState<GiftEgg | null>(null)
  const [poppingId, setPoppingId] = useState<string | null>(null)
  const eggTimer = useRef<number | null>(null)
  const popTimer = useRef<number | null>(null)
  const lastPhrase = useRef<string>("")
  const eggKey = useRef(0)

  useEffect(() => {
    return () => {
      if (eggTimer.current !== null) window.clearTimeout(eggTimer.current)
      if (popTimer.current !== null) window.clearTimeout(popTimer.current)
    }
  }, [])

  const openGift = (gift: (typeof GIFTS)[number], event: React.MouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    const phrase = pickPhrase(lastPhrase.current)
    lastPhrase.current = phrase
    eggKey.current += 1

    setEgg({
      id: gift.id,
      phrase,
      left: Math.min(Math.max(rect.x + rect.width / 2, 124), Math.max(124, window.innerWidth - 124)),
      top: rect.y - 12,
      key: eggKey.current,
    })
    setPoppingId(gift.id)
    void fireConfetti(rect.x + rect.width / 2, rect.y + rect.height / 2)

    if (eggTimer.current !== null) window.clearTimeout(eggTimer.current)
    eggTimer.current = window.setTimeout(() => setEgg(null), 4000)
    if (popTimer.current !== null) window.clearTimeout(popTimer.current)
    popTimer.current = window.setTimeout(() => setPoppingId(null), 700)
  }

  return (
    <>
      <div className="pointer-events-none fixed bottom-2 left-[192px] z-[2147483100] hidden items-end gap-2.5 lg:flex">
        {GIFTS.map((gift) => (
          <button
            key={gift.id}
            type="button"
            aria-label={`Abrir ${gift.alt.toLowerCase()}`}
            title={gift.alt}
            onClick={(event) => openGift(gift, event)}
            className="pointer-events-auto cursor-pointer bg-transparent p-0 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background rounded-md"
            style={{ transform: `rotate(${gift.tilt}deg)` }}
          >
            <span className={poppingId === gift.id ? styles.pop : undefined} style={{ display: "block" }}>
              {/* eslint-disable-next-line @next/next/no-img-element -- small local decoration, no optimizer needed */}
              <img
                src={gift.src}
                alt={gift.alt}
                draggable={false}
                className={cn(styles.image, "select-none")}
                style={{
                  width: gift.width,
                  animationDelay: `${gift.delay}s`,
                  animationDuration: `${gift.duration}s`,
                }}
              />
            </span>
          </button>
        ))}
      </div>

      {egg ? (
        <div
          key={egg.key}
          className={cn(styles.bubble, "z-[2147483100]")}
          style={{ left: egg.left, top: egg.top }}
        >
          {egg.phrase}
        </div>
      ) : null}
    </>
  )
}
