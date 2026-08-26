"use client"

/**
 * Diálogos de backing data del bento /pm — el respaldo de cada métrica:
 * ventanas de bache (de → hasta) por persona/inciativa y accesos del día
 * de una persona. Todo on-demand: el fetch de ventanas ocurre al abrir.
 */
import { useEffect, useState } from "react"

import { Badge } from "@/components/ui/badge"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import type { AccessLogEntry } from "@/lib/db/repos/login-logs"
import { getBacheWindowsAction, type BacheWindow } from "@/lib/actions/pm-dashboard"
import { LONG_BACHE_MINUTES } from "@/lib/domain/baches"

const argTimeFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: "America/Argentina/Buenos_Aires",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
})

function argTime(iso: string): string {
  return argTimeFormatter.format(new Date(iso))
}

function initialsOf(name: string): string {
  return name
    .split(" ")
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("")
}

// ---------------------------------------------------------------------------
// Accesos del día de una persona (client-side, datos ya en el dashboard)
// ---------------------------------------------------------------------------

export type AccessDayDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  subtitle?: string
  /** Entradas (ya filtradas por día/persona por quien abre el diálogo). */
  entries: AccessLogEntry[]
}

export function AccessDayDialog({ open, onOpenChange, title, subtitle, entries }: AccessDayDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[80vh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {subtitle ? <DialogDescription>{subtitle}</DialogDescription> : null}
        </DialogHeader>
        {entries.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">Sin accesos registrados.</p>
        ) : (
          <ul className="divide-y divide-foreground/5">
            {entries.map((entry) => (
              <li key={entry.id} className="flex items-center gap-3 py-2.5">
                <span
                  className="flex size-8 shrink-0 items-center justify-center rounded-full bg-foreground/8 text-[10px] font-semibold text-foreground/80"
                  aria-hidden
                >
                  {initialsOf(entry.personName ?? entry.email)}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium tabular-nums text-foreground">{argTime(entry.loggedInAt)}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {entry.ip ?? "—"}
                    <span className="mx-1.5 text-foreground/20">·</span>
                    {entry.location ?? "—"}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Ventanas de bache de una persona en una iniciativa (server action)
// ---------------------------------------------------------------------------

export type BachePersonDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  personName: string
  initiativeTitle: string
  taskId: string
  memberId: string
  desde: string
  hasta: string
}

export function BachePersonDialog({
  open,
  onOpenChange,
  personName,
  initiativeTitle,
  taskId,
  memberId,
  desde,
  hasta,
}: BachePersonDialogProps) {
  const [windows, setWindows] = useState<BacheWindow[] | null>(null)
  const [totalMinutes, setTotalMinutes] = useState<number | null>(null)
  const [thresholdMinutes, setThresholdMinutes] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setWindows(null)
    setError(null)
    getBacheWindowsAction(taskId, memberId, desde, hasta).then((result) => {
      if (cancelled) return
      if (result.ok) {
        setWindows(result.data.windows)
        setTotalMinutes(result.data.totalMinutes)
        setThresholdMinutes(result.data.thresholdMinutes)
      } else {
        setError(result.error)
      }
    })
    return () => {
      cancelled = true
    }
  }, [open, taskId, memberId, desde, hasta])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[80vh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{personName}</DialogTitle>
          <DialogDescription className="line-clamp-2">
            Baches en <span className="font-medium text-foreground">{initiativeTitle}</span> — cada gap es tiempo sin
            tarea entre un inicio y el siguiente (≥ {thresholdMinutes ?? "…"} min).
          </DialogDescription>
        </DialogHeader>

        {error ? (
          <p className="py-6 text-center text-sm text-destructive">{error}</p>
        ) : windows === null ? (
          <p className="py-6 text-center text-sm text-muted-foreground">Cargando gaps…</p>
        ) : windows.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            Sin gaps de bache para esta persona en el período.
          </p>
        ) : (
          <>
            <ul className="divide-y divide-foreground/5">
              {windows.map((window, index) => (
                <li key={`${window.date}-${window.from}-${index}`} className="flex items-center gap-3 py-2.5">
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{window.date}</span>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium tabular-nums text-foreground">
                      {window.from} → {window.to}
                    </p>
                    {window.minutes >= LONG_BACHE_MINUTES ? (
                      <Badge variant="destructive" className="mt-0.5">
                        Bache largo
                      </Badge>
                    ) : null}
                  </div>
                  <span className="shrink-0 text-sm font-semibold tabular-nums text-destructive">
                    {window.minutes}′
                  </span>
                </li>
              ))}
            </ul>
            <p className="border-t border-foreground/5 pt-2 text-center text-xs tabular-nums text-muted-foreground">
              {windows.length} gap(s) · {totalMinutes} min en el período
            </p>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
