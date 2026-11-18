"use client"

/**
 * "Horas de productividad" switch (S1/S7).
 *
 * Optimistic: the thumb moves immediately, the server confirms, and a failure
 * reverts it with a toast — never leave the user believing a refused activation
 * worked. The banner is the persistent proof of an OPEN interval (server truth),
 * so a reload or a second tab cannot hide an active mode.
 */
import { AnimatePresence, motion, useReducedMotion } from "motion/react"
import { useState } from "react"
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
    <section
      aria-label="Horas de productividad"
      className="rounded-xl border border-border/70 bg-card px-4 py-3 shadow-sm"
    >
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground">Horas de productividad</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Mientras está activo, tus baches no se cuentan. Igual que una reunión de Calendar.
          </p>
        </div>
        <Switch
          checked={active}
          disabled={pending}
          onCheckedChange={toggle}
          aria-label="Horas de productividad"
        />
      </div>
      <AnimatePresence initial={false}>
        {active ? (
          <motion.div
            key="banner"
            initial={reduceMotion ? false : { opacity: 0, y: -4, height: 0 }}
            animate={reduceMotion ? {} : { opacity: 1, y: 0, height: "auto" }}
            exit={reduceMotion ? {} : { opacity: 0, y: -4, height: 0 }}
            transition={{ duration: 0.22, ease: "easeOut" }}
            className="overflow-hidden"
          >
            <p className="mt-3 inline-flex items-center gap-2 rounded-full bg-primary/10 px-3 py-1 text-xs font-medium text-primary">
              <span className="relative flex size-2">
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-primary/60" />
                <span className="relative inline-flex size-2 rounded-full bg-primary" />
              </span>
              Activo desde {startedAt ? toArgTime(new Date(startedAt)) : "—"}
              {todaySeconds > 0 ? ` · ${formatMinutes(todaySeconds)} hoy` : null}
            </p>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </section>
  )
}
