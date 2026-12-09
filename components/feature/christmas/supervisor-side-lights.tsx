"use client"

import { usePathname } from "next/navigation"

import { cn } from "@/lib/utils"

import styles from "./supervisor-side-lights.module.css"

const WARM_COLORS = ["#ffd9a0", "#fff1cf", "#ffc53d", "#ffe9b8"] as const
const BULBS_PER_SIDE = 18

type StrandSide = "left" | "right"

/** Quadratic-bézier x (in a 24-wide viewBox) at parameter t, for a strand bowed toward `controlX`. */
function strandX(t: number, controlX: number): number {
  return (1 - t) * (1 - t) * 12 + 2 * (1 - t) * t * controlX + t * t * 12
}

/**
 * Warm vertical light strands down the left and right edges of every staff
 * view. Fixed to the viewport edges so they frame the whole page while
 * scrolling, and never sit on the navbar. Hidden below xl, where the panel
 * column leaves no side gutter. KelRun stays clean: it is immersive and
 * renders no nav chrome either.
 */
export function SupervisorSideLights() {
  const pathname = usePathname()
  if (pathname === "/kelrun" || pathname.startsWith("/kelrun/")) return null

  const strands: { side: StrandSide; controlX: number }[] = [
    { side: "left", controlX: 20 },
    { side: "right", controlX: 4 },
  ]

  return (
    <>
      {strands.map(({ side, controlX }) => (
        <div
          key={side}
          aria-hidden
          className={cn(
            styles.strand,
            side === "left" ? styles.strandLeft : styles.strandRight,
            "hidden xl:block",
          )}
        >
          <svg viewBox="0 0 24 100" preserveAspectRatio="none" className={styles.wire}>
            <path
              d={`M12 0 Q${controlX} 50 12 100`}
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              vectorEffect="non-scaling-stroke"
            />
          </svg>
          {Array.from({ length: BULBS_PER_SIDE }, (_, i) => {
            const t = (i + 0.5) / BULBS_PER_SIDE
            return (
              <span
                key={i}
                className={styles.bulb}
                style={
                  {
                    "--bulb": WARM_COLORS[i % WARM_COLORS.length],
                    top: `${t * 100}%`,
                    left: `${(strandX(t, controlX) / 24) * 100}%`,
                    animationDelay: `${(i % 9) * 0.23}s`,
                    animationDuration: `${2.6 + (i % 5) * 0.4}s`,
                  } as React.CSSProperties
                }
              />
            )
          })}
        </div>
      ))}
    </>
  )
}
