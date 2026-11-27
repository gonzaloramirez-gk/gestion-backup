/**
 * S7 audit view: every activation, closure and allowlist change with person,
 * actor, timestamps, duration and close reason (the evidence a supervisor uses
 * to accept or reject the use of the mode).
 *
 * Server component on purpose: this is a read-only ledger. No client state means
 * the printed timestamps are exactly what the server served.
 */
import type {
  PmProductivityHistory,
  ProductivityHistoryInterval,
} from "@/lib/services/productivity-hours-history"
import { toArgDate, toArgTime } from "@/lib/domain/date"

const PRODUCTIVITY = "#8b5cf6"

const CLOSE_REASON_LABEL: Record<string, string> = {
  user: "Desactivó",
  auto_day_end: "Cierre del día",
  auto_stale: "Cierre automático",
  revoked: "Baja de la lista",
}

function formatMinutes(seconds: number): string {
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`
}

function shortDate(date: string): string {
  const [, month, day] = date.split("-")
  return `${day}/${month}`
}

function timeOf(iso: string): string {
  return toArgTime(new Date(iso))
}

function closeLabel(interval: ProductivityHistoryInterval): string {
  if (interval.closedReason) return CLOSE_REASON_LABEL[interval.closedReason] ?? interval.closedReason
  return interval.expired ? "Venció sin cerrar" : "En curso"
}

export function PmProductivityHistoryView({ data }: { data: PmProductivityHistory }) {
  return (
    <div className="space-y-5">
      <section className="grid gap-3 sm:grid-cols-4">
        {[
          { label: "Activaciones", value: String(data.totals.activations) },
          { label: "Tiempo declarado", value: formatMinutes(data.totals.declaredSeconds) },
          { label: "Cierres automáticos", value: String(data.totals.autoClosed) },
          { label: "Cierres por baja", value: String(data.totals.revokedClosures) },
        ].map((tile) => (
          <div key={tile.label} className="rounded-2xl border border-border bg-card p-4">
            <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              {tile.label}
            </p>
            <p className="mt-1 text-2xl font-semibold tracking-tight text-foreground tabular-nums">
              {tile.value}
            </p>
          </div>
        ))}
      </section>

      <section className="overflow-hidden rounded-2xl border border-border bg-card">
        <header className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
          <h2 className="text-sm font-semibold text-foreground">Activaciones y cierres</h2>
          <span className="text-xs text-muted-foreground">Más recientes primero</span>
        </header>
        {data.intervals.length === 0 ? (
          <p className="px-4 py-6 text-sm text-muted-foreground">
            Sin activaciones en el rango.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="border-b border-border text-left text-[11px] uppercase tracking-wide text-muted-foreground">
                  <th className="px-4 py-2 font-medium">Persona</th>
                  <th className="px-2 py-2 font-medium">Célula</th>
                  <th className="px-2 py-2 font-medium">Día</th>
                  <th className="px-2 py-2 font-medium">Tramo</th>
                  <th className="px-2 py-2 text-right font-medium">Duración</th>
                  <th className="px-2 py-2 font-medium">Cierre</th>
                  <th className="px-4 py-2 font-medium">Activó</th>
                </tr>
              </thead>
              <tbody>
                {data.intervals.map((interval) => (
                  <tr key={interval.id} className="border-b border-border/60 last:border-0">
                    <td className="px-4 py-2 font-medium text-foreground">{interval.personName}</td>
                    <td className="px-2 py-2 text-muted-foreground">
                      {interval.celula ? `Célula ${interval.celula}` : "Sin célula"}
                    </td>
                    <td className="px-2 py-2 text-muted-foreground tabular-nums">
                      {shortDate(interval.date)}
                    </td>
                    <td className="px-2 py-2 text-muted-foreground tabular-nums">
                      {timeOf(interval.startedAt)}–{interval.effectiveEndedAt ? timeOf(interval.effectiveEndedAt) : "ahora"}
                    </td>
                    <td className="px-2 py-2 text-right font-semibold text-foreground tabular-nums">
                      {formatMinutes(interval.seconds)}
                    </td>
                    <td className="px-2 py-2">
                      <span
                        className="inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium"
                        style={
                          interval.closedReason === "revoked"
                            ? { backgroundColor: "rgba(239,68,68,0.1)", color: "rgb(220,38,38)" }
                            : interval.open && !interval.expired
                              ? { backgroundColor: "rgba(139,92,246,0.12)", color: PRODUCTIVITY }
                              : { backgroundColor: "rgba(120,120,120,0.12)", color: "currentColor" }
                        }
                      >
                        {closeLabel(interval)}
                      </span>
                    </td>
                    <td className="px-4 py-2 text-muted-foreground">{interval.actorName}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="overflow-hidden rounded-2xl border border-border bg-card">
        <header className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
          <h2 className="text-sm font-semibold text-foreground">Cambios de la lista</h2>
          <span className="text-xs text-muted-foreground">Alta y baja por email</span>
        </header>
        {data.members.length === 0 ? (
          <p className="px-4 py-6 text-sm text-muted-foreground">
            Sin altas ni bajas en el rango.
          </p>
        ) : (
          <ul className="divide-y divide-border/60">
            {data.members.map((event) => (
              <li key={event.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5">
                <span
                  className="inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold"
                  style={
                    event.action === "add"
                      ? { backgroundColor: "rgba(16,185,129,0.12)", color: "rgb(5,150,105)" }
                      : { backgroundColor: "rgba(239,68,68,0.1)", color: "rgb(220,38,38)" }
                  }
                >
                  {event.action === "add" ? "Alta" : "Baja"}
                </span>
                <span className="text-sm font-medium text-foreground">
                  {event.personName ?? event.email}
                </span>
                <span className="text-xs text-muted-foreground">{event.email}</span>
                <span className="ml-auto text-xs text-muted-foreground tabular-nums">
                  {shortDate(toArgDate(event.at))} · {timeOf(event.at)} · {event.actorName}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
