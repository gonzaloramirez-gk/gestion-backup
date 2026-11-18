"use client"

/**
 * "Horas de productividad" switch (S1/S7).
 *
 * Optimistic: the thumb moves immediately, the server confirms, and a failure
 * reverts it with a toast — never leave the user believing a refused activation
 * worked.
 *
 * The activation is a whole-page liquid state change: a WebGL mesh gradient
 * (Paper Shaders, ~8 KB gz) blooms behind the content through a portal to
 * <body>, so it lives in the page background and can never sit on top of the
 * text. It renders ONLY after the person touches the switch: loading the page
 * with an already-open interval never replays the effect (F5 is not a click).
 * Reduced motion keeps the state and freezes the shader.
 */
import { MeshGradient } from "@paper-design/shaders-react"
import { AnimatePresence, motion, useReducedMotion } from "motion/react"
import { useEffect, useState } from "react"
import { createPortal } from "react-dom"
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

/** The liquid shine, mounted on <body> and painted behind all content. */
function ProductivityAura({ visible, frozen }: { visible: boolean; frozen: boolean }) {
  return (
    <AnimatePresence>
      {visible ? (
        <motion.div
          key="productivity-aura"
          aria-hidden
          className="pointer-events-none fixed inset-0 -z-10 overflow-hidden"
          initial={frozen ? { opacity: 0 } : { opacity: 0, scale: 1.08 }}
          animate={frozen ? { opacity: 0.3 } : { opacity: 0.38, scale: 1 }}
          exit={frozen ? { opacity: 0 } : { opacity: 0, scale: 1.03 }}
          transition={{ duration: 1.5, ease: [0.16, 1, 0.3, 1] }}
        >
          <MeshGradient
            colors={["#071400", "#1f4200", "#57a80a", "#aef23a", "#0d2400"]}
            distortion={0.95}
            swirl={0.65}
            grainMixer={0.12}
            grainOverlay={0.06}
            speed={frozen ? 0 : 0.22}
            style={{ width: "100%", height: "100%" }}
          />
        </motion.div>
      ) : null}
    </AnimatePresence>
  )
}

export function ProductivityHoursSwitch({ state }: { state: ProductivitySwitchState }) {
  const router = useRouter()
  const reduceMotion = useReducedMotion()
  const [active, setActive] = useState(state.active)
  const [startedAt, setStartedAt] = useState(state.startedAt)
  const [todaySeconds, setTodaySeconds] = useState(state.todaySeconds)
  const [pending, setPending] = useState(false)
  /**
   * Only a real switch interaction unlocks the aura. This is what makes F5 and
   * first visits silent even when the interval is already open — and it is a
   * state (not a ref flipped in an effect), so StrictMode's double mount cannot
   * leak the effect.
   */
  const [engaged, setEngaged] = useState(false)
  const [portalHost, setPortalHost] = useState<HTMLElement | null>(null)

  useEffect(() => {
    setPortalHost(document.body)
  }, [])

  async function toggle(next: boolean) {
    if (pending) return
    const previous = { active, startedAt, todaySeconds }
    setPending(true)
    setEngaged(true)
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
    <>
      {portalHost ? createPortal(<ProductivityAura visible={engaged && active} frozen={Boolean(reduceMotion)} />, portalHost) : null}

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
