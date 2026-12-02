"use client"

import { useEffect, useState } from "react"
import { ImageIcon } from "lucide-react"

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

/**
 * GIFs pendientes. Dejalos en `public/team-runner/tutorial/` con estos nombres
 * y el tutorial los toma solo; mientras no existan, se muestra el placeholder.
 */
const TUTORIAL_GIFS = [
  { src: "/team-runner/tutorial/01-saltar.gif", label: "01-saltar.gif" },
  { src: "/team-runner/tutorial/02-agacharse.gif", label: "02-agacharse.gif" },
  { src: "/team-runner/tutorial/03-obstaculos.gif", label: "03-obstaculos.gif" },
  { src: "/team-runner/tutorial/04-poderes.gif", label: "04-poderes.gif" },
] as const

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
    const id = window.setInterval(() => setStep((current) => (current + 1) % STEPS.length), 3600)
    return () => window.clearInterval(id)
  }, [open])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Cómo jugar</DialogTitle>
          <DialogDescription>
            Cuatro cosas para mirar. El tutorial se repite solo.
          </DialogDescription>
        </DialogHeader>

        <TutorialMedia step={step} />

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

function TutorialMedia({ step }: { step: number }) {
  const gif = TUTORIAL_GIFS[step]

  return (
    <div className="relative flex h-60 items-center justify-center overflow-hidden rounded-2xl border border-dashed border-white/15 bg-[radial-gradient(circle_at_50%_20%,rgba(139,92,246,0.12),transparent_60%)]">
      <GifOrPlaceholder key={gif.src} src={gif.src} label={gif.label} alt={STEPS[step].title} />
      <div className="absolute top-4 left-4 rounded-full bg-background/70 px-3 py-1 text-[11px] font-medium text-muted-foreground">
        Paso {step + 1}/{STEPS.length}
      </div>
    </div>
  )
}

function GifOrPlaceholder({ src, label, alt }: { src: string; label: string; alt: string }) {
  const [failed, setFailed] = useState(false)

  if (failed) {
    return (
      <div className="flex flex-col items-center gap-2 px-6 text-center text-muted-foreground">
        <ImageIcon className="size-8" aria-hidden />
        <p className="text-sm font-medium text-foreground">GIF pendiente</p>
        <code className="rounded bg-white/5 px-2 py-1 text-[11px]">{label}</code>
        <p className="text-[11px]">Guardalo en public/team-runner/tutorial/</p>
      </div>
    )
  }

  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt={alt}
      className="h-full w-full object-contain"
      onError={() => setFailed(true)}
    />
  )
}
