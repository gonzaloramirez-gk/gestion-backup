"use client"

/**
 * Pills de célula dependientes (/seguimiento y /pm/seguimiento) — un nivel
 * de jerarquía debajo de las pills de iniciativa (spec 2026-09).
 *
 * Client con useTransition + router.push: el click da feedback instantáneo
 * (spinner en la pill + "Cargando célula…" con aria-busy/role=status en la
 * zona) mientras el server re-renderiza, sin bloquear las pills. Sin
 * prefetch en hover/focus (Fase 1 CPU Vercel 2026-12): cada prefetch de una
 * ruta force-dynamic dispara un SSR completo aunque no haya click. Las URLs vienen del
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

export type CelulaGroupEntry = {
  id: string
  label: string
  /** GET server-first que preserva rango + ?schema= y fija ?grupo=. */
  href: string
}

export function CelulaTabs({
  entries,
  active,
  ownCelula,
  groups,
  activeGroupId,
}: {
  entries: CelulaTabEntry[]
  /** Célula seleccionada (null = sin filtro explícito). */
  active: string | null
  /** Célula propia del supervisor (null = sin célula / vista PM). */
  ownCelula: string | null
  /**
   * Grupos de tareas (task-groups) para el desplegable final de la fila.
   * Opcional: sin prop no se renderiza (p.ej. /pm/seguimiento en esta entrega).
   */
  groups?: CelulaGroupEntry[]
  /** Grupo activo (?grupo=); excluyente con `active`. */
  activeGroupId?: string | null
}) {
  // Remount al aterrizar la navegación (nuevo active): el pendiente se
  // limpia solo, sin efectos ni setState en render.
  return (
    <CelulaTabsInner
      key={`${active ?? "none"}|${activeGroupId ?? "none"}`}
      entries={entries}
      active={active}
      ownCelula={ownCelula}
      groups={groups}
      activeGroupId={activeGroupId}
    />
  )
}

function CelulaTabsInner({
  entries,
  active,
  ownCelula,
  groups,
  activeGroupId,
}: {
  entries: CelulaTabEntry[]
  active: string | null
  ownCelula: string | null
  /** Grupos de tareas del desplegable (undefined = sin desplegable). */
  groups?: CelulaGroupEntry[]
  /** Grupo activo (?grupo=); excluyente con `active`. */
  activeGroupId?: string | null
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

  function goGroup(groupId: string) {
    const entry = groups?.find((g) => g.id === groupId)
    if (!entry || groupId === activeGroupId) return
    startTransition(() => {
      router.push(entry.href)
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
        {groups && groups.length > 0 ? (
          <select
            aria-label="Grupo de tareas"
            value={activeGroupId ?? ""}
            disabled={isPending}
            onChange={(event) => goGroup(event.target.value)}
            className={cn(
              "h-[30px] max-w-[200px] rounded-full px-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-70",
              activeGroupId
                ? "bg-foreground text-background hover:bg-foreground/90"
                : "bg-foreground/5 text-foreground hover:bg-foreground/10",
            )}
          >
            <option value="" disabled>
              Grupo…
            </option>
            {groups.map((group) => (
              <option key={group.id} value={group.id}>
                {group.label}
              </option>
            ))}
          </select>
        ) : null}
      </div>
      {isPending ? (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          Cargando célula{pendingCell ? ` ${pendingCell}` : ""}…
        </p>
      ) : null}
    </div>
  )
}
