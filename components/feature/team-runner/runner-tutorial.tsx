"use client"

import { useEffect, useState } from "react"
import Image from "next/image"
import { motion } from "motion/react"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { cn } from "@/lib/utils"

const STEPS = [
  {
    title: "Saltá",
    body: "Espacio o ↑ para saltar los rivales que vienen por el piso.",
  },
  {
    title: "Agachate",
    body: "↓ o S para pasar por abajo de los rivales altos.",
  },
  {
    title: "Sumá puntos",
    body: "Cada rival esquivado suma; la velocidad y la densidad suben.",
  },
  {
    title: "Atrapá poderes",
    body: "Escudo, cámara lenta y x2 aparecen en el camino. Usalos.",
  },
] as const

const POWERS = [
  { label: "S", name: "Escudo", color: "bg-sky-500/20 text-sky-300 ring-sky-400/40" },
  { label: "T", name: "Slow", color: "bg-violet-500/20 text-violet-300 ring-violet-400/40" },
  { label: "x2", name: "x2", color: "bg-amber-500/20 text-amber-300 ring-amber-400/40" },
]

export function RunnerTutorial({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const [step, setStep] = useState(0)

  useEffect(() => {
    if (!open) return
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setStep(0)
  }, [open])

  useEffect(() => {
    if (!open) return
    const id = window.setInterval(() => setStep((current) => (current + 1) % STEPS.length), 2800)
    return () => window.clearInterval(id)
  }, [open])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Cómo jugar</DialogTitle>
          <DialogDescription>
            Tres controles, cuatro cosas para mirar. El tutorial se repite solo.
          </DialogDescription>
        </DialogHeader>

        <TutorialStage step={step} />

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1.5">
            {STEPS.map((item, index) => (
              <button
                key={item.title}
                type="button"
                onClick={() => setStep(index)}
                aria-label={`Ver paso ${item.title}`}
                aria-current={index === step ? "step" : undefined}
                className={cn(
                  "h-1.5 rounded-full transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40",
                  index === step ? "w-6 bg-primary" : "w-3 bg-white/15 hover:bg-white/30",
                )}
              />
            ))}
          </div>
          <p className="min-w-0 flex-1 text-sm">
            <span className="font-semibold text-foreground">{STEPS[step].title}. </span>
            <span className="text-muted-foreground">{STEPS[step].body}</span>
          </p>
          <Button
            type="button"
            size="sm"
            className="focus-visible:bg-primary/80 focus-visible:outline-none focus-visible:ring-0"
            onClick={() => onOpenChange(false)}
          >
            Entendido
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function TutorialStage({ step }: { step: number }) {
  return (
    <div className="relative h-60 overflow-hidden rounded-2xl border border-white/10 bg-[radial-gradient(circle_at_50%_20%,rgba(139,92,246,0.18),transparent_60%)]">
      <div className="absolute inset-x-0 bottom-9 h-px bg-white/20" />
      <div className="absolute inset-x-0 bottom-0 h-9 bg-white/[0.03]" />

      {/* Jugador */}
      <motion.div
        key={`player-${step}`}
        className="absolute bottom-9 left-10 origin-bottom"
        initial={{ opacity: 0 }}
        animate={
          step === 0
            ? { opacity: 1, y: [0, -64, 0] }
            : step === 1
              ? { opacity: 1, y: 12, scaleY: 0.82 }
              : { opacity: 1, y: 0, scaleY: 1 }
        }
        transition={
          step === 0
            ? { duration: 1.3, repeat: Infinity, repeatDelay: 0.5, ease: "easeInOut" }
            : { duration: 0.35, ease: "easeOut" }
        }
      >
        <Image
          src={
            step === 0
              ? "/team-runner/player/jump.png"
              : step === 1
                ? "/team-runner/player/crouch.png"
                : "/team-runner/player/run-03.png"
          }
          alt=""
          width={step === 0 ? 307 : step === 1 ? 312 : 284}
          height={step === 0 ? 501 : step === 1 ? 351 : 423}
          className="h-24 w-auto drop-shadow-[0_0_24px_rgba(139,92,246,0.35)]"
        />
      </motion.div>

      {/* Rivales */}
      {step <= 2 ? (
        <motion.div
          key={`obstacle-${step}`}
          className={cn(
            "absolute right-0 rounded-md bg-slate-600 ring-1 ring-slate-400/40",
            step === 1 ? "bottom-24 h-4 w-24" : "bottom-9 h-10 w-7",
          )}
          initial={{ x: 220 }}
          animate={{ x: -140 }}
          transition={{ duration: step === 1 ? 1.8 : 1.4, repeat: Infinity, ease: "linear" }}
        />
      ) : null}

      {/* Puntaje */}
      {step === 2 ? (
        <motion.span
          className="absolute top-6 left-1/2 -translate-x-1/2 text-sm font-semibold tabular-nums text-emerald-300"
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: [0, 1, 0], y: -10 }}
          transition={{ duration: 1.4, repeat: Infinity, repeatDelay: 0.3 }}
        >
          +10
        </motion.span>
      ) : null}

      {/* Poderes */}
      {step === 3 ? (
        <div className="absolute inset-x-0 bottom-20 flex items-end justify-center gap-3">
          {POWERS.map((power, index) => (
            <motion.div
              key={power.name}
              className={cn(
                "flex size-12 flex-col items-center justify-center rounded-xl text-[11px] font-bold ring-1",
                power.color,
              )}
              initial={{ y: 16, opacity: 0 }}
              animate={{ y: [0, -8, 0], opacity: 1 }}
              transition={{ duration: 1.1, repeat: Infinity, repeatDelay: 0.2, delay: index * 0.12 }}
            >
              <span className="text-sm">{power.label}</span>
              <span className="text-[9px] font-medium opacity-80">{power.name}</span>
            </motion.div>
          ))}
        </div>
      ) : null}

      {/* Etiqueta del paso */}
      <div className="absolute top-4 left-4 rounded-full bg-background/70 px-3 py-1 text-[11px] font-medium text-muted-foreground">
        Paso {step + 1}/{STEPS.length}
      </div>
    </div>
  )
}
