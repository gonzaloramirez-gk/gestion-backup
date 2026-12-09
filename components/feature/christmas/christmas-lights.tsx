import { cn } from "@/lib/utils"

import styles from "./christmas-lights.module.css"

/**
 * Bulb colors, cycled along the string: warm red, pine green, gold, ice blue
 * and a soft pink. Readable over the dark first theme and still cheerful on
 * light.
 */
const BULB_COLORS = ["#ff5a5f", "#3ddc84", "#ffc53d", "#5aa9ff", "#ff86c8"] as const

/**
 * A garland of lights that hangs from the bottom edge of the person-area
 * navbar. Pure SVG + CSS: no images, no client JavaScript. Each bulb is a
 * flex unit containing its own scalloped wire segment, so the string fills
 * any width and the bulbs keep their round shape (the wire stretches, the
 * bulb does not).
 *
 * The twinkle is staggered per bulb and disabled under
 * `prefers-reduced-motion`.
 */
export function ChristmasLights({
  className,
  colors = BULB_COLORS,
  unitWidth,
}: {
  className?: string
  /** Bulb palette, cycled along the string. */
  colors?: readonly string[]
  /** Width of one scallop in px. Defaults to the compact 46px. */
  unitWidth?: number
}) {
  return (
    <div aria-hidden className={cn("pointer-events-none overflow-x-clip", className)}>
      <div
        className={styles.string}
        style={unitWidth ? ({ "--bulb-unit": `${unitWidth}px` } as React.CSSProperties) : undefined}
      >
        {Array.from({ length: 48 }, (_, i) => (
          <span key={i} className={styles.unit}>
            <svg viewBox="0 0 60 26" preserveAspectRatio="none" className={styles.wire}>
              <path
                d="M0 2 Q30 26 60 2"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                vectorEffect="non-scaling-stroke"
              />
            </svg>
            <span
              className={styles.bulb}
              style={
                {
                  "--bulb": colors[i % colors.length],
                  animationDelay: `${(i % 9) * 0.19}s`,
                  animationDuration: `${2.2 + (i % 5) * 0.32}s`,
                } as React.CSSProperties
              }
            />
          </span>
        ))}
      </div>
    </div>
  )
}
