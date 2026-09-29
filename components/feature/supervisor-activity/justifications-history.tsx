"use client"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { Badge } from "@/components/ui/badge"
import type { JustificationSupervisorGroup } from "@/lib/db/repos/gap-justifications-switch"
import { EXCESS_PERIOD_LABEL } from "@/lib/domain/baches"
import { cn } from "@/lib/utils"
import { ChevronDownIcon } from "lucide-react"

function initials(name: string | null): string {
  if (!name) return "?"
  const parts = name.split(" ").filter(Boolean)
  return parts
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("")
}

/**
 * Historial de justificaciones de baches (spec V1) — lectura pura sobre el
 * agregado del server, agrupado supervisor → usuario (orden del server
 * intacto). Resumen de activas arriba, filas compactas por usuario
 * (expandibles) y registros con la misma información de siempre.
 * Activa = status !== 'voided'; los minutos suman solo las activas.
 */
export function JustificationsHistory({ groups }: { groups: JustificationSupervisorGroup[] }) {
  const all = groups.flatMap((sup) => sup.users.flatMap((user) => user.justifications))
  const active = all.filter((justification) => justification.status !== "voided")
  const minutes = active.reduce((sum, justification) => sum + justification.minutes, 0)
  const userCount = groups.reduce((sum, sup) => sum + sup.users.length, 0)

  return (
    <AppleCard>
      <AppleCardHeader>
        <div>
          <AppleCardTitle>Justificaciones</AppleCardTitle>
          <AppleCardDescription>
            {active.length === 0
              ? "Motivo y link de los baches justificados, por supervisor y usuario."
              : `${active.length} justificación${active.length === 1 ? "" : "es"} activa${active.length === 1 ? "" : "s"} · motivo, link y estado.`}
          </AppleCardDescription>
        </div>
      </AppleCardHeader>

      {groups.length === 0 ? (
        <p className="py-10 text-center text-sm text-muted-foreground">Sin justificaciones en el período.</p>
      ) : (
        <div className="space-y-5">
          <dl className="grid grid-cols-2 gap-3 rounded-xl bg-muted/40 p-3 sm:grid-cols-4">
            <div>
              <dt className="text-xs text-muted-foreground">Justificaciones activas</dt>
              <dd className="text-lg font-semibold tabular-nums text-foreground">{active.length}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Minutos justificados</dt>
              <dd className="text-lg font-semibold tabular-nums text-foreground">{minutes}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Supervisores</dt>
              <dd className="text-lg font-semibold tabular-nums text-foreground">{groups.length}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Usuarios</dt>
              <dd className="text-lg font-semibold tabular-nums text-foreground">{userCount}</dd>
            </div>
          </dl>

          <ul className="space-y-5">
            {groups.map((sup) => {
              const supAll = sup.users.flatMap((user) => user.justifications)
              const supActive = supAll.filter((justification) => justification.status !== "voided")
              const supVoided = supAll.length - supActive.length
              const supMinutes = supActive.reduce((sum, justification) => sum + justification.minutes, 0)
              const celulas = [...new Set(sup.users.map((user) => user.celula).filter((celula) => celula !== null))]
              return (
                <li key={sup.supervisorId}>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                    <span
                      className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-[11px] font-semibold text-foreground/70"
                      aria-hidden
                    >
                      {initials(sup.supervisorName)}
                    </span>
                    <p className="min-w-0 flex-1 basis-32 truncate text-sm font-semibold text-foreground">
                      {sup.supervisorName}
                    </p>
                    {celulas.map((celula) => (
                      <Badge
                        key={celula}
                        variant="outline"
                        className="shrink-0 font-normal text-muted-foreground"
                      >
                        {celula}
                      </Badge>
                    ))}
                    <span className="shrink-0 rounded-full bg-foreground px-2.5 py-1 text-xs font-semibold tabular-nums text-background">
                      {supActive.length} activa{supActive.length === 1 ? "" : "s"} · {supMinutes} min
                    </span>
                    {supVoided > 0 ? (
                      <span className="shrink-0 text-xs text-muted-foreground">
                        +{supVoided} anulada{supVoided === 1 ? "" : "s"}
                      </span>
                    ) : null}
                  </div>

                  <ul className="mt-2 ml-12 space-y-2">
                    {sup.users.map((user) => {
                      const userActive = user.justifications.filter(
                        (justification) => justification.status !== "voided",
                      )
                      const userVoided = user.justifications.length - userActive.length
                      const userMinutes = userActive.reduce(
                        (sum, justification) => sum + justification.minutes,
                        0,
                      )
                      const lastDate = user.justifications.reduce(
                        (max, justification) => (justification.gapDate > max ? justification.gapDate : max),
                        user.justifications[0]?.gapDate ?? "",
                      )
                      return (
                        <li key={user.personId ?? user.memberId}>
                          <details className="group rounded-lg bg-muted/40 px-3 py-2">
                            <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 [&::-webkit-details-marker]:hidden">
                              <span className="min-w-0 flex-1 basis-32 truncate text-sm font-medium text-foreground">
                                {user.memberName}
                              </span>
                              {user.celula ? (
                                <Badge variant="outline" className="shrink-0 font-normal text-muted-foreground">
                                  {user.celula}
                                </Badge>
                              ) : null}
                              <span className="shrink-0 rounded-full bg-blue-500/10 px-2 py-0.5 text-xs font-medium tabular-nums text-blue-600 dark:text-blue-400">
                                {userActive.length} activa{userActive.length === 1 ? "" : "s"}
                              </span>
                              {userVoided > 0 ? (
                                <span className="shrink-0 text-xs text-muted-foreground">
                                  +{userVoided} anulada{userVoided === 1 ? "" : "s"}
                                </span>
                              ) : null}
                              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                                {userMinutes} min
                              </span>
                              {lastDate ? (
                                <span className="shrink-0 text-xs text-muted-foreground">
                                  Última {lastDate}
                                </span>
                              ) : null}
                              <ChevronDownIcon
                                className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
                                aria-hidden
                              />
                            </summary>
                            <ul className="mt-1.5 space-y-1.5">
                              {user.justifications.map((justification) => {
                                const voided = justification.status === "voided"
                                // El histórico agrupa ventanas Y exceso (anchor 083):
                                // la fila de exceso NO tiene borde de ventana real
                                // (sus columnas guardan los bordes del período), así
                                // que se etiqueta con el período en vez de mostrarla
                                // como un bache "09:15 → 13:00".
                                const isExcess = justification.anchorKind === "excess"
                                const period = justification.excessPeriod
                                const rangeLabel =
                                  isExcess && period
                                    ? EXCESS_PERIOD_LABEL[period]
                                    : `${justification.windowFrom} → ${justification.windowTo}`
                                return (
                                  <li
                                    key={justification.id}
                                    className={cn(
                                      "rounded-lg px-3 py-2",
                                      voided ? "bg-muted/40" : "border border-blue-500/20 bg-blue-500/10",
                                    )}
                                  >
                                    <p className="flex flex-wrap items-baseline gap-x-2 text-sm">
                                      <span className="font-medium text-foreground">{justification.taskTitle}</span>
                                      <span className="text-xs tabular-nums text-muted-foreground">
                                        {justification.gapDate} · {rangeLabel} · {justification.minutes} min
                                      </span>
                                      {isExcess ? (
                                        <Badge
                                          variant="outline"
                                          className="border-amber-500/40 font-normal text-amber-600 dark:text-amber-400"
                                        >
                                          Exceso
                                        </Badge>
                                      ) : null}
                                      {voided ? (
                                        <Badge variant="outline" className="font-normal text-muted-foreground">
                                          Anulada
                                        </Badge>
                                      ) : null}
                                    </p>
                                    <p
                                      className={cn(
                                        "mt-0.5 text-sm",
                                        voided ? "text-muted-foreground" : "text-foreground",
                                      )}
                                    >
                                      {justification.motive}
                                    </p>
                                    <p className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                                      {justification.link && !voided ? (
                                        <a
                                          href={justification.link}
                                          target="_blank"
                                          rel="noreferrer"
                                          className="inline-flex items-center gap-1 rounded-full bg-blue-500/10 px-2.5 py-1 text-xs font-medium text-blue-600 transition-colors hover:bg-blue-500/20 dark:text-blue-400"
                                        >
                                          Ver link
                                        </a>
                                      ) : null}
                                      <span>
                                        {justification.authorName ?? "Supervisor"} ·{" "}
                                        {justification.createdAt.slice(0, 10)}
                                        {voided && justification.voidedAt
                                          ? ` · anulada el ${justification.voidedAt.slice(0, 10)}`
                                          : null}
                                      </span>
                                    </p>
                                  </li>
                                )
                              })}
                            </ul>
                          </details>
                        </li>
                      )
                    })}
                  </ul>
                </li>
              )
            })}
          </ul>
        </div>
      )}
    </AppleCard>
  )
}
