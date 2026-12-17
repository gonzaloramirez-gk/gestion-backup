"use client"

/**
 * Access logs: one card per person per day — the FIRST access is the
 * headline; when there are more, a "Ver más" button opens a modal with
 * every access of that person that day. Server-first: the date picker
 * navigates with ?date= on the CURRENT path and the server re-renders.
 */
import Link from "next/link"
import { usePathname } from "next/navigation"
import { useState } from "react"
import { CalendarDaysIcon, ChevronRightIcon, GlobeIcon, MonitorIcon, ShieldCheckIcon, UserRoundIcon } from "lucide-react"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { IpProvidersLine } from "@/components/feature/ip-providers"
import { IpRiskBadge } from "@/components/feature/ip-risk-badge"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Empty } from "@/components/ui/empty"
import type { AccessLogGroup } from "@/lib/db/repos/login-logs-switch"
import { todayISO } from "@/lib/domain/date"

type AccessLogsProps = {
  entries: AccessLogGroup[]
  /** ART date "YYYY-MM-DD" of the current filter, or null for history. */
  selectedDate: string | null
  /** Células disponibles para el filtro (del roster global). */
  celulas?: string[]
  /** personId → células a las que pertenece (para filtrar). */
  celulaByPerson?: Record<string, string[]>
  /** Célula activa por default (la del supervisor). */
  defaultCelula?: string | null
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

/** Full timestamp for the modal rows (dd/mm, HH:MM). */
function formatFull(iso: string): string {
  const date = new Date(iso)
  return date.toLocaleString("es-AR", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  })
}

export function AccessLogsSection({
  entries,
  selectedDate,
  celulas = [],
  celulaByPerson = {},
  defaultCelula = null,
}: AccessLogsProps) {
  const pathname = usePathname()
  const today = todayISO()
  const [detail, setDetail] = useState<AccessLogGroup | null>(null)
  const [celulaFilter, setCelulaFilter] = useState<string>(defaultCelula ?? "all")

  const visible = celulaFilter === "all"
    ? entries
    : entries.filter((group) => group.personId && (celulaByPerson[group.personId] ?? []).includes(celulaFilter))

  return (
    <AppleCard>
      <AppleCardHeader>
        <div className="flex items-center gap-2">
          <ShieldCheckIcon className="size-4 text-muted-foreground" aria-hidden />
          <AppleCardTitle>Logs de acceso</AppleCardTitle>
        </div>
        <AppleCardDescription>
          Quién entró a “Mis tareas” y a qué hora — se muestra la primera entrada del día por persona.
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
        {celulas.length > 1 ? (
          <div className="grid gap-1">
            <Label htmlFor="access-celula" className="text-xs text-muted-foreground">
              Célula
            </Label>
            <Select value={celulaFilter} onValueChange={(value) => setCelulaFilter(value ?? "all")}>
              <SelectTrigger id="access-celula" aria-label="Filtrar por célula" className="w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todas</SelectItem>
                {celulas.map((c) => (
                  <SelectItem key={c} value={c}>
                    {c}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}
      </div>

      {visible.length === 0 ? (
        <Empty>
          {celulaFilter !== "all"
            ? `Sin accesos de ${celulaFilter}${selectedDate ? " para el día seleccionado" : ""}.`
            : `Sin accesos registrados${selectedDate ? " para el día seleccionado" : " todavía"}.`}
        </Empty>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2">
          {visible.map((group) => (
            <li
              key={group.personId ?? group.email}
              className="flex items-center gap-3 rounded-2xl border border-foreground/10 bg-card p-3.5 shadow-sm"
            >
              <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-foreground/5 text-foreground">
                <UserRoundIcon className="size-4" aria-hidden />
              </span>
              <div className="min-w-0 flex-1">
                {group.personId ? (
                  <Link
                    href={`/asistencias/${group.personId}`}
                    className="group/name inline-flex max-w-full items-center gap-1 truncate rounded text-sm font-medium text-foreground transition-colors hover:text-primary"
                    aria-label={`Ver historial de accesos de ${group.personName ?? group.email}`}
                    title="Ver historial completo de accesos"
                  >
                    <span className="truncate">{group.personName ?? group.email}</span>
                    <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground transition-colors group-hover/name:text-primary" aria-hidden />
                  </Link>
                ) : (
                  <p className="truncate text-sm font-medium text-foreground">{group.personName ?? group.email}</p>
                )}
                {!group.matched ? (
                  <Badge variant="outline" className="ml-2 border-amber-500/40 text-amber-600 dark:text-amber-400">
                    sin emparejar
                  </Badge>
                ) : null}
                <IpRiskBadge risk={group.first.ipRisk} isProxy={group.first.ipIsProxy} className="ml-2" />
                <p className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                  <span className="inline-flex items-center gap-1 tabular-nums">
                    <MonitorIcon className="size-3" aria-hidden /> {formatWhen(group.first.loggedInAt)}
                  </span>
                  <span className="inline-flex items-center gap-1 tabular-nums">
                    <GlobeIcon className="size-3" aria-hidden />
                    {group.first.location ? `${group.first.location} · IP ${group.first.ip ?? "—"}` : group.first.ip ?? "sin IP"}
                  </span>
                  <IpProvidersLine log={group.first} className="basis-full" />
                </p>
              </div>

              {group.total > 1 ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setDetail(group)}
                  className="shrink-0 gap-1 text-xs"
                >
                  Ver más ({group.total})
                  <ChevronRightIcon className="size-3" aria-hidden />
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      {/* Modal: todos los accesos de la persona ese día */}
      <Dialog open={detail !== null} onOpenChange={(open) => !open && setDetail(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              Accesos de {detail?.personName ?? detail?.email ?? "esta persona"}
            </DialogTitle>
            <DialogDescription>
              {detail?.total} entrada{detail?.total === 1 ? "" : "s"} en el día
              {selectedDate ? ` (${selectedDate})` : ""}. La primera es la que ves en la tarjeta.
            </DialogDescription>
          </DialogHeader>

          {detail ? (
            <ul className="max-h-72 space-y-2 overflow-y-auto">
              {detail.entries.map((entry) => (
                <li
                  key={entry.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-muted/40 px-3 py-2 text-sm"
                >
                  <span className="inline-flex items-center gap-1.5 tabular-nums text-foreground">
                    <MonitorIcon className="size-3.5 text-muted-foreground" aria-hidden />
                    {formatFull(entry.loggedInAt)}
                  </span>
                  <span className="inline-flex items-center gap-1.5 text-xs tabular-nums text-muted-foreground">
                    <GlobeIcon className="size-3.5" aria-hidden />
                    {entry.location ? `${entry.location} · IP ${entry.ip ?? "—"}` : entry.ip ?? "sin IP"}
                  </span>
                  <IpRiskBadge risk={entry.ipRisk} isProxy={entry.ipIsProxy} />
                  <IpProvidersLine log={entry} className="basis-full" />
                </li>
              ))}
            </ul>
          ) : null}

          <DialogFooter>
            <Button variant="outline" onClick={() => setDetail(null)}>
              Cerrar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </AppleCard>
  )
}
