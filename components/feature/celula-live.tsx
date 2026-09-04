/**
 * "Ahora en mi celula trabajando en plataforma" — strip en vivo del home
 * del supervisor (server-first, estático: sin estado global, sin animación
 * — respeta reduced-motion por construcción).
 *
 * Solo ACTIVOS (con actividad hoy y en una iniciativa ahora): una fila por
 * miembro activo con nombre, pill de iniciativa actual (UN solo
 * color lock — emerald — sin importar la iniciativa), horario de inicio y
 * jornada con tooltip como en seguimiento, hace X min, punto
 * ámbar si cambió hoy (tooltip "A→B 10:05 → volvió 11:00") y semáforo rojo
 * SOLO ante bache real (descanso+ no explicado por switch). Los inactivos
 * no se renderizan (ni fila ni conteo en el header). El <details> colapsado
 * muestra la mini-línea del día coloreada por iniciativa.
 */
import { AppleCard, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import type { LiveCellStatus } from "@/lib/services/seguimiento"
import {
  formatArgTime,
  formatDuration,
  truncateLabel,
} from "@/components/feature/seguimiento/format"

/** Paleta fija por iniciativa (índice estable por render, desaturada). */
const INITIATIVE_BARS = [
  "bg-emerald-500/70 dark:bg-emerald-400/70",
  "bg-sky-500/70 dark:bg-sky-400/70",
  "bg-amber-500/70 dark:bg-amber-400/70",
  "bg-violet-500/60 dark:bg-violet-400/60",
  "bg-rose-500/60 dark:bg-rose-400/60",
] as const

function haceLabel(minutes: number | null): string {
  if (minutes === null) return "Sin entregas"
  if (minutes <= 0) return "ahora mismo"
  if (minutes < 60) return `hace ${minutes} min`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `hace ${hours} h` : `hace ${hours} h ${rest} min`
}

function switchTooltip(status: LiveCellStatus["members"][number]): string {
  return status.switches
    .map((sw) => {
      const from = sw.fromName ?? truncateLabel(sw.fromSchema, 14)
      const to = sw.toName ?? truncateLabel(sw.toSchema, 14)
      const returned = sw.returnedAtIso ? ` → volvió ${formatArgTime(sw.returnedAtIso)}` : ""
      return `${from}→${to} ${formatArgTime(sw.atIso)}${returned}`
    })
    .join(" · ")
}

export function CelulaLive({ status }: { status: LiveCellStatus }) {
  // Solo activos: intervalos hoy Y con iniciativa actual. Los inactivos
  // (sin actividad hoy) no se renderizan — ni fila, ni conteo en el header.
  const activos = status.members.filter(
    (member) => member.intervalsToday > 0 && member.currentInitiative !== null,
  )

  // Índice de color por schema en orden de aparición (estable en el render).
  const colorOf = new Map<string, (typeof INITIATIVE_BARS)[number]>()
  for (const member of activos) {
    for (const interval of member.timeline?.intervals ?? []) {
      if (interval.schemaId && !colorOf.has(interval.schemaId)) {
        colorOf.set(interval.schemaId, INITIATIVE_BARS[colorOf.size % INITIATIVE_BARS.length])
      }
    }
  }

  // Conteos del header SOLO sobre activos (iniciativa actual + cambios).
  const countsByInitiative = new Map<string, { name: string | null; count: number }>()
  for (const member of activos) {
    const initiative = member.currentInitiative
    if (!initiative) continue
    const entry = countsByInitiative.get(initiative.schemaId)
    if (entry) entry.count += 1
    else countsByInitiative.set(initiative.schemaId, { name: initiative.name, count: 1 })
  }
  const switchedCount = activos.filter((member) => member.switchCount > 0).length

  const headerCounts = [
    ...[...countsByInitiative.entries()].map(
      ([schemaId, entry]) => `${entry.count} en ${truncateLabel(entry.name ?? schemaId, 18)}`,
    ),
    ...(switchedCount > 0 ? [`${switchedCount} cambiaron`] : []),
  ].join(" · ")

  return (
    <AppleCard>
      <AppleCardHeader>
        <div>
          <AppleCardTitle>Ahora en mi celula trabajando en plataforma</AppleCardTitle>
          <p className="mt-1 text-sm tabular-nums text-muted-foreground">
            {headerCounts || "Nadie trabajando en plataforma ahora"}
          </p>
        </div>
      </AppleCardHeader>
      {status.members.length === 0 ? (
        <p className="text-sm text-muted-foreground">Sin miembros en esta célula.</p>
      ) : activos.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nadie trabajando en plataforma ahora</p>
      ) : (
        <ul className="divide-y divide-foreground/5">
          {activos.map((member) => {
            const coverage = member.timeline?.coverage
            const span =
              coverage != null
                ? new Date(coverage.endIso).getTime() - new Date(coverage.startIso).getTime()
                : 0
            const startMs = coverage != null ? new Date(coverage.startIso).getTime() : 0
            const currentName =
              member.currentInitiative?.name ?? member.currentInitiative?.schemaId ?? "Sin iniciativa"
            return (
              <li key={member.memberId} className="py-2.5">
                <div className="flex items-center gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-foreground">
                      {member.displayName}
                    </p>
                    <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      {member.currentInitiative ? (
                        <span className="inline-flex items-center rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium tabular-nums text-emerald-700 dark:text-emerald-300">
                          {truncateLabel(
                            member.currentInitiative.name ?? member.currentInitiative.schemaId,
                            24,
                          )}
                        </span>
                      ) : null}
                      {coverage != null && Number.isFinite(startMs) && span > 0 ? (
                        <span
                          title={`${formatArgTime(coverage.startIso)} → ${formatArgTime(coverage.endIso)} · ${currentName}`}
                          className="cursor-default text-[11px] tabular-nums text-muted-foreground"
                        >
                          Inicio {formatArgTime(coverage.startIso)} · {formatDuration(span / 1000)}
                        </span>
                      ) : null}
                    </p>
                  </div>
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {haceLabel(member.minutesSinceLast)}
                  </span>
                  {member.switchCount > 0 ? (
                    <span
                      title={switchTooltip(member)}
                      aria-label={`Cambió de iniciativa: ${switchTooltip(member)}`}
                      className="size-2 shrink-0 rounded-full bg-amber-500 dark:bg-amber-400"
                    />
                  ) : null}
                  <span
                    aria-label={
                      member.minutesSinceLast === null
                        ? "Sin actividad"
                        : member.hasRealGap
                          ? "Con bache real"
                          : "Al día"
                    }
                    title={
                      member.minutesSinceLast === null
                        ? "Sin actividad"
                        : member.hasRealGap
                          ? "Con bache real"
                          : "Al día"
                    }
                    className={
                      member.minutesSinceLast === null
                        ? "size-2 shrink-0 rounded-full bg-muted-foreground/30"
                        : member.hasRealGap
                          ? "size-2 shrink-0 rounded-full bg-red-500 dark:bg-red-400"
                          : "size-2 shrink-0 rounded-full bg-emerald-500 dark:bg-emerald-400"
                    }
                  />
                </div>
                {member.timeline && span > 0 ? (
                  <details className="mt-1.5">
                    <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">
                      Ver línea del día
                    </summary>
                    <div
                      className="relative mt-1.5 h-2 w-full overflow-hidden rounded bg-muted/40"
                      role="img"
                      aria-label={`Línea del día de ${member.displayName}`}
                    >
                      {(member.timeline.intervals ?? []).map((interval) => {
                        const fromMs = new Date(interval.startIso).getTime()
                        const toMs = new Date(interval.endIso).getTime()
                        if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return null
                        const left = Math.max(0, Math.min(100, ((fromMs - startMs) / span) * 100))
                        const width = Math.max(
                          0,
                          Math.min(100 - left, ((toMs - fromMs) / span) * 100),
                        )
                        if (width <= 0.5) return null
                        const name = interval.initiativeName ?? interval.schemaId ?? "Sin iniciativa"
                        return (
                          <span
                            key={`${interval.taskId}|${interval.startIso}`}
                            title={`${formatArgTime(interval.startIso)} → ${formatArgTime(interval.endIso)} · ${name}`}
                            className={`absolute inset-y-0 ${interval.schemaId ? (colorOf.get(interval.schemaId) ?? "bg-emerald-500/70") : "bg-muted-foreground/40"}`}
                            style={{ left: `${left}%`, width: `${width}%` }}
                          />
                        )
                      })}
                    </div>
                  </details>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
    </AppleCard>
  )
}
