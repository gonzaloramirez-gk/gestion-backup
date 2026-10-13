/**
 * Hero de la iniciativa (/analytics, S6): el NETO como número protagonista +
 * los 4 términos del tiempo (bruto, bache, justificado, pendiente) y una barra
 * de composición Neto | Bache pendiente sobre el bruto. Sin sparklines falsas:
 * todo el gráfico sale de los totales reales del service.
 */
import {
  AppleCard,
  AppleCardDescription,
  AppleCardHeader,
  AppleCardTitle,
} from "@/components/feature/card"
import { formatDuration } from "@/components/feature/seguimiento/format"
import type { InitiativeTimeTotals } from "@/lib/domain/initiative-times"

export function InitiativeTimesHero({
  totals,
  scopeLabel,
  rangeLabel,
}: {
  totals: InitiativeTimeTotals
  scopeLabel: string
  rangeLabel: string
}) {
  const tiles = [
    { label: "Bruto", value: formatDuration(totals.brutoSeconds), hint: "tiempo de tareas entregado" },
    { label: "Bache", value: formatDuration(totals.bacheSeconds), hint: "pausas de ≥ 10 min (bruto)" },
    { label: "Exceso", value: formatDuration(totals.excesoSeconds), hint: "tramos < 10 min por período" },
    { label: "Justificado", value: formatDuration(totals.justSeconds), hint: "bache + exceso con motivo" },
    { label: "Pendiente", value: formatDuration(totals.pendienteSeconds), hint: "lo que descuenta al bruto" },
  ]
  // Escalas sobre el bruto (clamp: pendiente y neto nunca exceden el bruto).
  const base = totals.brutoSeconds > 0 ? totals.brutoSeconds : 0
  const netoPct = base > 0 ? Math.min(100, Math.max(0, (totals.netoSeconds / base) * 100)) : 0
  const pendientePct = base > 0 ? Math.min(100, Math.max(0, (totals.pendienteSeconds / base) * 100)) : 0

  return (
    <AppleCard>
      <AppleCardHeader>
        <div>
          <AppleCardTitle>Tiempo de la iniciativa</AppleCardTitle>
          <AppleCardDescription>
            {rangeLabel} · {scopeLabel}
          </AppleCardDescription>
        </div>
        <div className="text-right">
          <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Neto</p>
          <p className="text-3xl font-bold tracking-tight tabular-nums">{formatDuration(totals.netoSeconds)}</p>
        </div>
      </AppleCardHeader>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        {tiles.map((tile) => (
          <div key={tile.label} className="rounded-2xl bg-foreground/[0.03] p-3 ring-1 ring-foreground/5">
            <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{tile.label}</p>
            <p className="mt-1 text-xl font-semibold tabular-nums">{tile.value}</p>
            <p className="mt-0.5 text-xs text-muted-foreground/80">{tile.hint}</p>
          </div>
        ))}
      </div>

      <div>
        <div className="flex h-3 w-full overflow-hidden rounded-full bg-foreground/5" role="img"
          aria-label={`Composición: ${formatDuration(totals.netoSeconds)} de neto y ${formatDuration(totals.pendienteSeconds)} de bache pendiente`}>
          <div className="h-full bg-foreground" style={{ width: `${netoPct}%` }} />
          <div className="h-full bg-destructive/70" style={{ width: `${pendientePct}%` }} />
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-foreground" aria-hidden /> Neto {formatDuration(totals.netoSeconds)}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-destructive/70" aria-hidden /> Bache pendiente {formatDuration(totals.pendienteSeconds)}
          </span>
          <span>Bruto {formatDuration(totals.brutoSeconds)} = Neto + bache pendiente</span>
        </div>
      </div>
    </AppleCard>
  )
}
