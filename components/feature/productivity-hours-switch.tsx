"use client"

/**
 * "Horas de productividad" switch (S1/S7).
 *
 * Optimistic: the thumb moves immediately, the server confirms, and a failure
 * reverts it with a toast — never leave the user believing a refused activation
 * worked.
 *
 * The activation is a whole-page state change, not a hidden flag: a lime liquid
 * aura drifts behind the content (body background class, so it never washes the
 * text), a one-shot wave sweeps the screen at the edge change, and the card
 * itself glows while the mode is on. Reduced motion keeps the state, drops the
 * movement.
 */
import { AnimatePresence, motion, useReducedMotion } from "motion/react"
import { useEffect, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { toast } from "sonner"

import { Switch } from "@/components/ui/switch"
import { toArgTime } from "@/lib/domain/date"
import { toggleProductivityHoursAction } from "@/lib/actions/productivity-hours"
import type { ProductivitySwitchState } from "@/lib/services/productivity-hours"

function formatMinutes(seconds: number): string {
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`
}

export function ProductivityHoursSwitch({ state }: { state: ProductivitySwitchState }) {
  const router = useRouter()
  const reduceMotion = useReducedMotion()
  const [active, setActive] = useState(state.active)
  const [startedAt, setStartedAt] = useState(state.startedAt)
  const [todaySeconds, setTodaySeconds] = useState(state.todaySeconds)
  const [pending, setPending] = useState(false)
  /** Bumped on every edge so the one-shot wave remounts. */
  const [wave, setWave] = useState(0)
  const firstRender = useRef(true)

  // Persistent aura: a class on <html> so the animated gradient lives in the
  // page background and can never sit on top of the text.
  useEffect(() => {
    document.documentElement.classList.toggle("productivity-aura", active)
    return () => document.documentElement.classList.remove("productivity-aura")
  }, [active])

  // One-shot wave on each real edge (never on first paint).
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false
      return
    }
    if (!reduceMotion) setWave((value) => value + 1)
  }, [active, reduceMotion])

  async function toggle(next: boolean) {
    if (pending) return
    const previous = { active, startedAt, todaySeconds }
    setPending(true)
    setActive(next)
    if (!next) setStartedAt(null)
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
      toast.success(next ? "Modo concentración activado" : "Modo concentración desactivado")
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
      {wave > 0 ? (
        <motion.div
          key={wave}
          aria-hidden
          className="pointer-events-none fixed inset-0 z-50"
          style={{
            background:
              "radial-gradient(circle at 50% 15%, color-mix(in oklab, var(--primary) 45%, transparent), transparent 60%)",
            mixBlendMode: "screen",
          }}
          initial={{ opacity: 0.4, scale: 0.85 }}
          animate={{ opacity: 0, scale: 1.35 }}
          transition={{ duration: 0.9, ease: "easeOut" }}
        />
      ) : null}

      <section
        aria-label="Horas de productividad"
        className={
          active
            ? "rounded-xl border border-primary/50 bg-card px-4 py-3 shadow-[0_0_36px_-14px_var(--primary)] transition-[box-shadow,border-color] duration-500"
            : "rounded-xl border border-border/70 bg-card px-4 py-3 transition-[box-shadow,border-color] duration-500"
        }
      >
        <div className="flex items-center justify-between gap-4">
          <p className="text-sm font-medium text-foreground">Horas de productividad</p>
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
              disabled={pending}
              onCheckedChange={toggle}
              aria-label="Horas de productividad"
            />
          </div>
        </div>
      </section>
    </>
  )
}
