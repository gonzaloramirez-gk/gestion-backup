"use client"

import { useEffect, useRef, useState } from "react"

import { cn } from "@/lib/utils"

import styles from "./floating-supervisor-assets.module.css"

type Side = "left" | "right"

type Asset = {
  id: string
  src: string
  side: Side
  /** 0..1 position inside the side gutter. */
  gutter: number
  /** 0..1 position in the viewport height. */
  top: number
  width: number
  /** Approximate rendered height, used only to clamp the home position. */
  height: number
  /** Resting tilt in degrees. */
  tilt: number
  delay: number
  duration: number
  /** Clickable gift: opens with fireworks and a random Christmas phrase. */
  gift?: boolean
}

const ASSETS: Asset[] = [
  {
    id: "mantecol-right",
    src: "/christmas/mantecol.png",
    side: "right",
    gutter: 0.38,
    top: 0.06,
    width: 92,
    height: 40,
    tilt: -7,
    delay: 0,
    duration: 6.5,
  },
  {
    id: "fruit-salad-right",
    src: "/christmas/fruit-salad.png",
    side: "right",
    gutter: 0.58,
    top: 0.18,
    width: 84,
    height: 79,
    tilt: 6,
    delay: 0.7,
    duration: 7.2,
  },
  {
    id: "sidra-right",
    src: "/christmas/sidra-real.png",
    side: "right",
    gutter: 0.42,
    top: 0.34,
    width: 52,
    height: 164,
    tilt: -5,
    delay: 1.4,
    duration: 7.5,
  },
  {
    id: "wrapped-gift-right",
    src: "/christmas/wrapped-gift.png",
    side: "right",
    gutter: 0.6,
    top: 0.57,
    width: 68,
    height: 74,
    tilt: 7,
    delay: 2.1,
    duration: 6.9,
    gift: true,
  },
  {
    id: "pan-dulce-right",
    src: "/christmas/pan-dulce.png",
    side: "right",
    gutter: 0.62,
    top: 0.72,
    width: 80,
    height: 76,
    tilt: -6,
    delay: 2.8,
    duration: 8,
  },
  {
    id: "kelsoft-gift-right",
    src: "/christmas/kelsoft-gift.png",
    side: "right",
    gutter: 0.4,
    top: 0.87,
    width: 60,
    height: 81,
    tilt: 5,
    delay: 3.5,
    duration: 7.4,
    gift: true,
  },
]

export const PHRASES = [
  "¡Feliz Nochebuena!",
  "¡Brindis con sidra para todos!",
  "Que nunca falte el pan dulce",
  "¡Feliz Navidad!",
  "A brindar por un año hermoso",
  "¡Feliz Navidad y próspero Año Nuevo!",
  "Que la mesa esté llena de cosas ricas",
  "¡Salud, dinero y amor!",
  "Garrapiñada para endulzar el día",
  "¡Feliz Navidad! A seguir sumando",
  "¡Feliz Navidad, che!",
  "Panza llena, corazón contento",
  "¡Que reviente el brindis!",
  "Turrón, pan dulce y sidra: trío perfecto",
  "¡Feliz Nochebuena, familia!",
  "Que el Año Nuevo te encuentre brindando",
  "Garrapiñada y mesa larga",
  "¡Salud para toda la banda!",
  "En Navidad, mejor en familia",
  "¡Feliz Navidad! A celebrar",
  "Vitel toné para todos",
  "Que no falte el turrón en la mesa",
] as const

const CONFETTI_COLORS = ["#ffc53d", "#fff1cf", "#ef4444", "#2faa6b", "#ffffff"]

type Position = { x: number; y: number }

type EasterEgg = {
  id: string
  phrase: string
  centerX: number
  top: number
  bottom: number
  key: number
}

const COMPACT_BREAKPOINT = 1536
const COMPACT_SCALE = 0.7

function assetSize(asset: Asset, vw: number): { width: number; height: number } {
  const scale = vw < COMPACT_BREAKPOINT ? COMPACT_SCALE : 1
  return { width: Math.round(asset.width * scale), height: Math.round(asset.height * scale) }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function homePositions(
  vw: number,
  vh: number,
  columnWidth: number,
  assets: Asset[],
): Record<string, Position> {
  // Each shell centers its column (supervisor max-w-5xl = 1024px, person area
  // max-w-6xl = 1152px). The decorations live in the side gutter beside it.
  const gutter = Math.max(0, (vw - columnWidth) / 2)
  const positions: Record<string, Position> = {}

  for (const asset of assets) {
    const size = assetSize(asset, vw)
    const center = gutter * asset.gutter
    const x = asset.side === "left" ? center - size.width / 2 : vw - center - size.width / 2
    const y = vh * asset.top
    positions[asset.id] = {
      x: clamp(x, 8, vw - size.width - 8),
      y: clamp(y, 8, vh - size.height - 8),
    }
  }

  return positions
}

export async function fireConfetti(centerX: number, centerY: number): Promise<void> {
  try {
    const mod = await import("canvas-confetti")
    const resolved = (mod as { default?: unknown }).default ?? mod
    if (typeof resolved !== "function") return
    const fire = resolved as (options: Record<string, unknown>) => void
    const origin = { x: centerX / window.innerWidth, y: centerY / window.innerHeight }
    const base = {
      origin,
      colors: CONFETTI_COLORS,
      // Above the app chrome (and the dev preview scroller) so the burst is
      // actually visible where the gift sits.
      zIndex: 200,
      ticks: 220,
    }
    fire({ ...base, particleCount: 90, spread: 85, startVelocity: 38, scalar: 1.1 })
    window.setTimeout(() => fire({ ...base, particleCount: 60, spread: 120, startVelocity: 30 }), 120)
    window.setTimeout(() => fire({ ...base, particleCount: 40, spread: 70, startVelocity: 24, scalar: 0.9 }), 260)
  } catch {
    // Decoration only: if confetti cannot load, the phrase still shows.
  }
}

/**
 * Christmas products floating in a side gutter. Every item floats gently with
 * a slight resting tilt and can be grabbed and dragged; on release it glides
 * back home. The two gifts are clickable: they pop, burst confetti behind
 * them and show a random Christmas phrase.
 *
 * Hidden below xl: under that width there is no gutter to decorate.
 */
function FloatingAssetsImpl({
  assets,
  columnWidth,
  zIndex,
}: {
  assets: Asset[]
  columnWidth: number
  zIndex?: number
}) {
  const [vw, setVw] = useState(0)
  const [positions, setPositions] = useState<Record<string, Position>>({})
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [returningId, setReturningId] = useState<string | null>(null)
  const [poppingId, setPoppingId] = useState<string | null>(null)
  const [egg, setEgg] = useState<EasterEgg | null>(null)
  const dragRef = useRef<{
    id: string
    dx: number
    dy: number
    width: number
    height: number
    startX: number
    startY: number
  } | null>(null)
  const returnTimer = useRef<number | null>(null)
  const eggTimer = useRef<number | null>(null)
  const popTimer = useRef<number | null>(null)
  const lastPhraseById = useRef<Record<string, string>>({})

  useEffect(() => {
    const sync = () => {
      setVw(window.innerWidth)
      setPositions(homePositions(window.innerWidth, window.innerHeight, columnWidth, assets))
    }
    sync()
    window.addEventListener("resize", sync)
    return () => {
      window.removeEventListener("resize", sync)
      if (returnTimer.current !== null) window.clearTimeout(returnTimer.current)
      if (eggTimer.current !== null) window.clearTimeout(eggTimer.current)
      if (popTimer.current !== null) window.clearTimeout(popTimer.current)
    }
  }, [assets, columnWidth])

  const triggerEgg = (asset: Asset) => {
    const element = document.querySelector(`[data-asset-id="${asset.id}"]`)
    const rect = element?.getBoundingClientRect()
    if (!rect) return

    const last = lastPhraseById.current[asset.id]
    const candidates = PHRASES.filter((phrase) => phrase !== last)
    const phrase = candidates[Math.floor(Math.random() * candidates.length)]
    lastPhraseById.current[asset.id] = phrase

    setEgg({
      id: asset.id,
      phrase,
      centerX: rect.x + rect.width / 2,
      top: rect.y,
      bottom: rect.bottom,
      key: Date.now(),
    })
    setPoppingId(asset.id)
    void fireConfetti(rect.x + rect.width / 2, rect.y + rect.height / 2)

    if (eggTimer.current !== null) window.clearTimeout(eggTimer.current)
    eggTimer.current = window.setTimeout(() => setEgg(null), 4000)
    if (popTimer.current !== null) window.clearTimeout(popTimer.current)
    popTimer.current = window.setTimeout(() => setPoppingId(null), 700)
  }

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>, asset: Asset) => {
    const position = positions[asset.id]
    if (!position) return

    const element = event.currentTarget
    try {
      element.setPointerCapture(event.pointerId)
    } catch {
      // Synthetic pointers (tests) have no active capture target.
    }
    dragRef.current = {
      id: asset.id,
      dx: event.clientX - position.x,
      dy: event.clientY - position.y,
      width: element.offsetWidth,
      height: element.offsetHeight,
      startX: event.clientX,
      startY: event.clientY,
    }
    setDraggingId(asset.id)
    event.preventDefault()
  }

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag) return

    const x = clamp(event.clientX - drag.dx, 8, window.innerWidth - drag.width - 8)
    const y = clamp(event.clientY - drag.dy, 8, window.innerHeight - drag.height - 8)
    setPositions((prev) => ({ ...prev, [drag.id]: { x, y } }))
  }

  const endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag) return

    dragRef.current = null
    setDraggingId(null)
    try {
      event.currentTarget.releasePointerCapture(event.pointerId)
    } catch {
      // Already released.
    }

    // A press-and-release without real movement is a click: gifts open.
    const moved = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY)
    const asset = assets.find((item) => item.id === drag.id)
    if (moved < 6 && asset?.gift) triggerEgg(asset)

    // Glide back home.
    const home = homePositions(window.innerWidth, window.innerHeight, columnWidth, assets)[drag.id]
    if (!home) return
    setReturningId(drag.id)
    setPositions((prev) => ({ ...prev, [drag.id]: home }))
    if (returnTimer.current !== null) window.clearTimeout(returnTimer.current)
    returnTimer.current = window.setTimeout(() => {
      setReturningId((current) => (current === drag.id ? null : current))
    }, 480)
  }

  const eggBelow = egg !== null && egg.top < 110
  const eggLeft = egg ? clamp(egg.centerX, 124, Math.max(124, vw - 124)) : 0

  return (
    <div
      aria-hidden
      className="pointer-events-none fixed inset-0 z-30 hidden xl:block"
      style={zIndex !== undefined ? { zIndex } : undefined}
    >
      {assets.map((asset) => {
        const position = positions[asset.id]
        if (!position) return null

        const dragging = draggingId === asset.id
        const returning = returningId === asset.id
        const popping = poppingId === asset.id
        return (
          <div
            key={asset.id}
            data-asset-id={asset.id}
            className={styles.item}
            style={{
              left: position.x,
              top: position.y,
              width: assetSize(asset, vw).width,
              zIndex: dragging ? 40 : 10,
              transform: `rotate(${asset.tilt}deg)`,
              transition: returning
                ? "left 0.45s cubic-bezier(0.22, 1, 0.36, 1), top 0.45s cubic-bezier(0.22, 1, 0.36, 1)"
                : "none",
            }}
            onPointerDown={(event) => onPointerDown(event, asset)}
            onPointerMove={onPointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onDragStart={(event) => event.preventDefault()}
          >
            <span className={popping ? styles.pop : undefined} style={{ display: "block" }}>
              {/* eslint-disable-next-line @next/next/no-img-element -- small local decoration, no optimizer needed */}
              <img
                src={asset.src}
                alt=""
                draggable={false}
                className={styles.image}
                style={{
                  animationDelay: `${asset.delay}s`,
                  animationDuration: `${asset.duration}s`,
                  animationPlayState: dragging ? "paused" : "running",
                }}
              />
            </span>
          </div>
        )
      })}

      {egg ? (
        <div
          key={egg.key}
          className={cn(styles.bubble, eggBelow && styles.bubbleBelow)}
          style={{ left: eggLeft, top: eggBelow ? egg.bottom + 14 : egg.top - 12 }}
        >
          {egg.phrase}
        </div>
      ) : null}
    </div>
  )
}

/** Right gutter of the supervisor panel (max-w-5xl column). */
export function FloatingSupervisorAssets() {
  return <FloatingAssetsImpl assets={ASSETS} columnWidth={1024} />
}

/**
 * Fixed Christmas tree in the bottom-left corner of the supervisor panel.
 * Static (no float animation) at 80% opacity.
 */
export function SupervisorCornerTree() {
  return (
    <>
      {/* eslint-disable-next-line @next/next/no-img-element -- local decoration, no optimizer needed */}
      <img
        src="/christmas/christmas-tree.png"
        alt=""
        aria-hidden
        draggable={false}
        className={cn(styles.corner, styles.cornerLeft, "z-20 hidden w-[110px] opacity-80 xl:block 2xl:w-[150px]")}
      />
    </>
  )
}
