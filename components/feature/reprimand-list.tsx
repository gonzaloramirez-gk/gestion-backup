import { REPRIMAND_LABEL, type Reprimand } from "@/lib/domain"

/** "30 oct 2026" — fecha de un apercibimiento (día único, sin rango). */
function formatDate(dateISO: string): string {
  return new Date(`${dateISO}T00:00:00`).toLocaleDateString("es-AR", {
    month: "short",
    day: "numeric",
    year: "numeric",
  })
}

/**
 * Histórico de apercibimientos de una persona. Presentacional: lo usan la
 * vista dinámica del miembro (`/members/[id]`, supervisor) y la del matcheador
 * (`/pm/matcheadores/[personId]`, PM) con los mismos datos person-scoped.
 */
export function ReprimandList({
  reprimands,
  emptyMessage,
}: {
  reprimands: Reprimand[]
  emptyMessage: string
}) {
  if (reprimands.length === 0) {
    return <p className="px-3 py-6 text-center text-sm text-muted-foreground">{emptyMessage}</p>
  }

  return (
    <ul className="divide-y divide-foreground/5">
      {reprimands.map((reprimand) => (
        <li
          key={reprimand.id}
          className="flex min-h-[44px] flex-wrap items-center justify-between gap-2 py-2"
        >
          <span className="flex min-w-0 items-center gap-2">
            <span aria-hidden className="size-2 shrink-0 rounded-full bg-reprimand" />
            <span className="min-w-0 truncate text-sm font-medium text-foreground" title={reprimand.note}>
              {reprimand.note}
            </span>
          </span>
          <span className="flex shrink-0 items-baseline gap-2.5">
            <span className="text-sm text-muted-foreground tabular-nums">
              {formatDate(reprimand.date)}
            </span>
            <span className="text-xs text-muted-foreground">
              {reprimand.createdByName ? `por ${reprimand.createdByName}` : REPRIMAND_LABEL}
            </span>
          </span>
        </li>
      ))}
    </ul>
  )
}
