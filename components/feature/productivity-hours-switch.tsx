"use client"

/**
 * "Horas de productividad" switch (S1/S7).
 *
 * Optimistic: the thumb moves immediately, the server confirms, and a failure
 * reverts it with a toast — never leave the user believing a refused activation
 * worked.
 *
 * The state change is signalled by a ONE-SHOT expanding wave that starts at the
 * switch, crosses the whole page and disappears. Nothing persists: the only
 * permanent colour is the switch card itself (border + glow) while the mode is
 * on. The wave fires from the click handler, never from a mount effect, so F5
 * and first visits are silent by construction.
 */
import { AnimatePresence, motion, useReducedMotion } from "motion/react"
import { useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { toast } from "sonner"

import { Switch } from "@/components/ui/switch"
import { toArgTime } from "@/lib/domain/date"
import { PRODUCTIVITY_WINDOW_END_LABEL } from "@/lib/domain/productivity-hours"
import { toggleProductivityHoursAction } from "@/lib/actions/productivity-hours"
import type { ProductivitySwitchState } from "@/lib/services/productivity-hours"

function formatMinutes(seconds: number): string {
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`
}

type Ripple = { id: number; x: number; y: number; radius: number; soft: boolean }

/** Expands from the switch to past the farthest viewport corner, then dies. */
function StateRipple({ ripple, frozen }: { ripple: Ripple; frozen: boolean }) {
  if (frozen) return null
  const size = ripple.radius * 2
  return (
    <motion.span
      aria-hidden
      className="pointer-events-none absolute rounded-full"
      style={{
        left: ripple.x,
        top: ripple.y,
        width: size,
        height: size,
        marginLeft: -ripple.radius,
        marginTop: -ripple.radius,
        background:
          "radial-gradient(circle, color-mix(in oklab, var(--primary) 38%, transparent) 0%, color-mix(in oklab, var(--primary) 14%, transparent) 42%, transparent 68%)",
        mixBlendMode: "screen",
      }}
      initial={{ scale: 0.04, opacity: ripple.soft ? 0.3 : 0.6 }}
      animate={{ scale: 1, opacity: 0 }}
      transition={{ duration: ripple.soft ? 0.8 : 1.1, ease: [0.16, 1, 0.3, 1] }}
    />
  )
}

export function ProductivityHoursSwitch({ state }: { state: ProductivitySwitchState }) {
  const router = useRouter()
  const reduceMotion = useReducedMotion()
  const anchorRef = useRef<HTMLElement>(null)
  const [active, setActive] = useState(state.active)
  const [startedAt, setStartedAt] = useState(state.startedAt)
  const [todaySeconds, setTodaySeconds] = useState(state.todaySeconds)
  const [pending, setPending] = useState(false)
  const [ripples, setRipples] = useState<Ripple[]>([])

  function fireRipple(soft: boolean) {
    const rect = anchorRef.current?.getBoundingClientRect()
    const x = rect ? rect.left + rect.width / 2 : window.innerWidth / 2
    const y = rect ? rect.top + rect.height / 2 : window.innerHeight / 2
    const radius = Math.hypot(
      Math.max(x, window.innerWidth - x),
      Math.max(y, window.innerHeight - y),
    )
    const id = Date.now() + Math.random()
    setRipples((prev) => [...prev, { id, x, y, radius, soft }])
    window.setTimeout(() => setRipples((prev) => prev.filter((ripple) => ripple.id !== id)), 1400)
  }

  async function toggle(next: boolean) {
    if (pending) return
    const previous = { active, startedAt, todaySeconds }
    setPending(true)
    setActive(next)
    if (!next) setStartedAt(null)
    fireRipple(!next)
    try {
      const result = await toggleProductivityHoursAction(next)
      if (!result.ok) {
        setActive(previous.active)
        setStartedAt(previous.startedAt)
        setTodaySeconds(previous.todaySeconds)
        toast.error(result.error)
        return
      }
      setActive(result.state.active)
      setStartedAt(result.state.startedAt)
      setTodaySeconds(result.state.todaySeconds)
      toast.success(next ? "Horas de productividad activadas" : "Horas de productividad desactivadas")
      router.refresh()
    } catch {
      setActive(previous.active)
      setStartedAt(previous.startedAt)
      setTodaySeconds(previous.todaySeconds)
      toast.error("No se pudo cambiar el modo. Probá de nuevo.")
    } finally {
      setPending(false)
    }
  }

  return (
    <>
      <AnimatePresence>
        {ripples.length > 0 ? (
          <motion.div
            key="ripples"
            aria-hidden
            className="pointer-events-none fixed inset-0 z-50 overflow-hidden"
            exit={{ opacity: 0 }}
          >
            {ripples.map((ripple) => (
              <StateRipple key={ripple.id} ripple={ripple} frozen={Boolean(reduceMotion)} />
            ))}
          </motion.div>
        ) : null}
      </AnimatePresence>

      <section
        ref={anchorRef}
        aria-label="Horas de productividad"
        className={
          active
            ? "rounded-xl border border-primary/50 bg-card px-4 py-3 shadow-[0_0_36px_-14px_var(--primary)] transition-[box-shadow,border-color] duration-500"
            : "rounded-xl border border-border/70 bg-card px-4 py-3 transition-[box-shadow,border-color] duration-500"
        }
      >
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">Horas de productividad</p>
            {!state.available && !active ? (
              <p className="text-[11px] text-muted-foreground">Se cierra a las {PRODUCTIVITY_WINDOW_END_LABEL}</p>
            ) : null}
          </div>
          <div className="flex items-center gap-3">
            <AnimatePresence initial={false}>
              {active ? (
                <motion.p
                  key="since"
                  initial={reduceMotion ? false : { opacity: 0, x: 6 }}
                  animate={reduceMotion ? {} : { opacity: 1, x: 0 }}
                  exit={reduceMotion ? {} : { opacity: 0, x: 6 }}
                  transition={{ duration: 0.2 }}
                  className="text-xs font-medium text-primary"
                >
                  desde {startedAt ? toArgTime(new Date(startedAt)) : "—"}
                  {todaySeconds > 0 ? ` · ${formatMinutes(todaySeconds)}` : null}
                </motion.p>
              ) : null}
            </AnimatePresence>
            <Switch
              checked={active}
              disabled={pending || !state.available}
              onCheckedChange={toggle}
              aria-label="Horas de productividad"
            />
          </div>
        </div>
      </section>
    </>
  )
}
