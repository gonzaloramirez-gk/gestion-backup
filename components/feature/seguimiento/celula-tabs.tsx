"use client"

/**
 * Pills de célula dependientes (/seguimiento y /pm/seguimiento) — un nivel
 * de jerarquía debajo de las pills de iniciativa (spec 2026-09).
 *
 * Client con useTransition + router.push: el click da feedback instantáneo
 * (spinner en la pill + "Cargando célula…" con aria-busy/role=status en la
 * zona) mientras el server re-renderiza, sin bloquear las pills. Prefetch en
 * hover/focus para que el destino suela estar listo. Las URLs vienen del
 * server (buildSeguimientoCelulaHref: preservan rango + ?schema=); acá solo
 * se navega. <a> con href real = mejora progresiva (abrir en pestaña sigue
 * funcionando).
 */
import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { Loader2Icon } from "lucide-react"

import { cn } from "@/lib/utils"

export type CelulaTabEntry = {
  cell: string
  /** GET server-first que preserva rango + ?schema= y fija ?celula=. */
  href: string
}

export function CelulaTabs({
  entries,
  active,
  ownCelula,
}: {
  entries: CelulaTabEntry[]
  /** Célula seleccionada (null = sin filtro explícito). */
  active: string | null
  /** Célula propia del supervisor (null = sin célula / vista PM). */
  ownCelula: string | null
}) {
  // Remount al aterrizar la navegación (nuevo active): el pendiente se
  // limpia solo, sin efectos ni setState en render.
  return <CelulaTabsInner key={active ?? "none"} entries={entries} active={active} ownCelula={ownCelula} />
}

function CelulaTabsInner({
  entries,
  active,
  ownCelula,
}: {
  entries: CelulaTabEntry[]
  active: string | null
  ownCelula: string | null
}) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [pendingCell, setPendingCell] = useState<string | null>(null)

  function go(href: string, cell: string) {
    if (cell === active) return
    setPendingCell(cell)
    startTransition(() => {
      router.push(href)
    })
  }

  return (
    <div className="rounded-2xl border border-foreground/10 bg-card p-3">
      <p className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Células</p>
      <div
        className="flex flex-wrap gap-1.5"
        role="tablist"
        aria-label="Célula"
        aria-busy={isPending}
        aria-live="polite"
      >
        {entries.map(({ cell, href }) => {
          const own = cell === ownCelula
          const selected = cell === active
          const pending = cell === pendingCell && isPending
          return (
            <a
              key={cell}
              href={href}
              role="tab"
              aria-selected={selected}
              aria-busy={pending}
              aria-disabled={pending}
              onClick={(event) => {
                event.preventDefault()
                go(href, cell)
              }}
              onMouseEnter={() => router.prefetch(href)}
              onFocus={() => router.prefetch(href)}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-sm transition-colors",
                selected
                  ? "bg-foreground font-medium text-background"
                  : own
                    ? "bg-foreground/10 font-medium text-foreground hover:bg-foreground/15"
                    : "bg-foreground/5 text-muted-foreground hover:bg-foreground/10",
                pending && "pointer-events-none opacity-70",
              )}
            >
              {pending ? <Loader2Icon className="size-3.5 animate-spin" aria-hidden /> : null}
              {own ? `Mi célula (${cell})` : cell}
            </a>
          )
        })}
      </div>
      {isPending ? (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          Cargando célula{pendingCell ? ` ${pendingCell}` : ""}…
        </p>
      ) : null}
    </div>
  )
}
