"use client"

/**
 * Access logs: who logged into /mis-tareas, when, from which IP and
 * location — translated to plain language. Server-first: the date picker
 * navigates with ?date= on the CURRENT path and the server re-renders.
 */
import Link from "next/link"
import { usePathname } from "next/navigation"
import { CalendarDaysIcon, GlobeIcon, MonitorIcon, ShieldCheckIcon, UserRoundIcon } from "lucide-react"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Empty } from "@/components/ui/empty"
import type { AccessLogEntry } from "@/lib/db/repos/login-logs"
import { todayISO } from "@/lib/domain/date"

type AccessLogsProps = {
  entries: AccessLogEntry[]
  /** ART date "YYYY-MM-DD" of the current filter, or null for history. */
  selectedDate: string | null
}

function formatWhen(iso: string): string {
  const date = new Date(iso)
  return date.toLocaleString("es-AR", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  })
}

export function AccessLogsSection({ entries, selectedDate }: AccessLogsProps) {
  const pathname = usePathname()
  const today = todayISO()

  return (
    <AppleCard>
      <AppleCardHeader>
        <div className="flex items-center gap-2">
          <ShieldCheckIcon className="size-4 text-muted-foreground" aria-hidden />
          <AppleCardTitle>Logs de acceso</AppleCardTitle>
        </div>
        <AppleCardDescription>
          Quién entró a "Mis tareas", a qué hora y desde dónde. La ubicación se resuelve por IP cuando es posible.
        </AppleCardDescription>
      </AppleCardHeader>

      {/* Filtro por fecha */}
      <div className="flex flex-wrap items-end gap-3 px-2 pb-3 sm:px-3">
        <div className="grid gap-1">
          <Label htmlFor="access-date" className="text-xs text-muted-foreground">
            Ver día
          </Label>
          <div className="flex items-center gap-2">
            <Link href={pathname} aria-label="Ver histórico completo">
              <Badge
                variant={selectedDate === null ? "default" : "outline"}
                className="cursor-pointer px-2.5 py-1 text-xs"
              >
                Histórico
              </Badge>
            </Link>
            <form action={pathname} method="get" className="flex items-center gap-2">
              <Input
                id="access-date"
                name="date"
                type="date"
                defaultValue={selectedDate ?? today}
                max={today}
                className="h-8 w-40 text-xs"
              />
              <button
                type="submit"
                className="rounded-full bg-foreground px-3 py-1 text-xs font-medium text-background transition-opacity hover:opacity-90"
              >
                Ver
              </button>
            </form>
            {selectedDate ? (
              <Link href={`${pathname}?date=${selectedDate}`} aria-label="Refrescar">
                <CalendarDaysIcon className="size-4 text-muted-foreground" aria-hidden />
              </Link>
            ) : null}
          </div>
        </div>
      </div>

      {entries.length === 0 ? (
        <Empty>Sin accesos registrados{selectedDate ? " para el día seleccionado" : " todavía"}.</Empty>
      ) : (
        <ul className="divide-y divide-foreground/5">
          {entries.map((log) => (
            <li key={log.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-2 py-3 text-sm sm:px-3">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-foreground/5 text-foreground">
                <UserRoundIcon className="size-4" aria-hidden />
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium text-foreground">
                  {log.personName ?? log.email}
                  {!log.matched ? (
                    <Badge variant="outline" className="ml-2 border-amber-500/40 text-amber-600 dark:text-amber-400">
                      sin emparejar
                    </Badge>
                  ) : null}
                </p>
                <p className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                  <span className="inline-flex items-center gap-1 tabular-nums">
                    <MonitorIcon className="size-3" aria-hidden /> {formatWhen(log.loggedInAt)}
                  </span>
                  <span className="inline-flex items-center gap-1 tabular-nums">
                    <GlobeIcon className="size-3" aria-hidden />
                    {log.location ?? log.ip ?? "sin IP"}
                  </span>
                </p>
              </div>
            </li>
          ))}
        </ul>
      )}
    </AppleCard>
  )
}
