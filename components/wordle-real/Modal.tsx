"use client"

/**
 * Modal del wordle (paridad visual con el clon `components/common/Modal`):
 * bottom-sheet en mobile y centrado en sm+, título karnak + subTítulo, cierre
 * por X / Escape / click afuera. Portado a las primitivas del tracker (el clon
 * usaba headlessui, que no existe acá).
 */
import * as React from "react"
import { XIcon } from "lucide-react"

import { cn } from "@/lib/utils"

interface ModalProps {
  isOpen: boolean
  onClose: () => void
  children?: React.ReactNode
  title: string
  subTitle?: string
  className?: string
}

export default function Modal({ isOpen, onClose, children, title, subTitle, className }: ModalProps) {
  React.useEffect(() => {
    if (!isOpen) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [isOpen, onClose])

  if (!isOpen) return null

  return (
    <div className="fixed inset-0 z-50 overflow-y-auto bg-white/50 motion-safe:animate-in motion-safe:fade-in motion-safe:duration-150 dark:bg-black/50" onClick={onClose}>
      <div className="flex min-h-full items-end justify-center text-center sm:items-center sm:p-4">
        <div
          className={cn(
            "font-franklin max-h-screen w-full max-w-screen overflow-y-auto rounded-lg rounded-b-none border p-8 text-left align-middle",
            "motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-95 motion-safe:duration-150",
            "border-neutral-100 bg-white drop-shadow-2xl transition-all",
            "sm:max-w-lg sm:rounded-b-lg",
            "dark:border-neutral-800 dark:bg-neutral-950 dark:text-white",
            className,
          )}
          onClick={(event) => event.stopPropagation()}
        >
          <header className="relative mb-4 w-full">
            {subTitle ? (
              <div className="flex flex-col gap-1 pt-7">
                <h2 className="font-karnak-condensed text-3xl font-bold">{title}</h2>
                <span className="font-karnak text-xl font-medium">{subTitle}</span>
              </div>
            ) : (
              <h2 className="font-karnak-condensed text-center text-2xl font-bold">{title}</h2>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Cerrar"
              className="absolute top-0 right-0 cursor-pointer text-neutral-700 outline-hidden dark:text-neutral-200"
            >
              <XIcon className="size-5" />
            </button>
          </header>

          {children}
        </div>
      </div>
    </div>
  )
}
