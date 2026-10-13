/**
 * Tabla por INICIATIVA de la vista por usuario (/analytics): Iniciativa ·
 * Inicio · Fin · Días · Bruto · Bache · Justificado · Neto, con fila Total.
 * Server-render: los números ya vienen calculados por el service.
 */
import { formatDuration } from "@/components/feature/seguimiento/format"
import { formatSecondsOfDayHm, type InitiativeTimeTotals } from "@/lib/domain/initiative-times"
import type { UserTimesInitiativeRow } from "@/lib/services/initiative-times"

export function UserTimesTable({
  rows,
  totals,
}: {
  rows: UserTimesInitiativeRow[]
  totals: InitiativeTimeTotals
}) {
  if (rows.length === 0) {
    return <p className="text-sm text-muted-foreground">Sin actividad en el rango para este usuario.</p>
  }
  const brutoSumSeconds = rows.reduce((sum, row) => sum + row.brutoSeconds, 0)
  const overlapSeconds = Math.max(0, brutoSumSeconds - totals.brutoSeconds)
  return (
    <>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-foreground/10 text-left text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              <th className="py-2 pr-4 font-medium">Iniciativa</th>
              <th className="py-2 pr-4 font-medium">Inicio</th>
              <th className="py-2 pr-4 font-medium">Fin</th>
              <th className="py-2 pr-4 text-right font-medium">Días</th>
              <th className="py-2 pr-4 text-right font-medium">Bruto</th>
              <th className="py-2 pr-4 text-right font-medium">Solapado</th>
              <th className="py-2 pr-4 text-right font-medium">Bache</th>
              <th className="py-2 pr-4 text-right font-medium">Exceso</th>
              <th className="py-2 pr-4 text-right font-medium">Justificado</th>
              <th className="py-2 text-right font-medium">Neto</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-foreground/5">
            {rows.map((row) => (
              <tr key={`${row.source}:${row.initiativeId}`}>
                <td className="py-2 pr-4">
                  <span className="font-medium">{row.name}</span>
                  <span className="ml-2 text-xs text-muted-foreground">
                    {row.source === "sheet" ? "Planilla" : "Plataforma"}
                  </span>
                </td>
                <td className="py-2 pr-4 tabular-nums">{formatSecondsOfDayHm(row.startSeconds)}</td>
                <td className="py-2 pr-4 tabular-nums">{formatSecondsOfDayHm(row.endSeconds)}</td>
                <td className="py-2 pr-4 text-right tabular-nums">{row.days}</td>
                <td className="py-2 pr-4 text-right tabular-nums">{formatDuration(row.brutoSeconds)}</td>
                <td className="py-2 pr-4 text-right tabular-nums">
                  {row.solapadoSeconds > 0 ? formatDuration(row.solapadoSeconds) : "—"}
                </td>
                <td className="py-2 pr-4 text-right tabular-nums">{formatDuration(row.bacheSeconds)}</td>
                <td className="py-2 pr-4 text-right tabular-nums">
                  {row.excesoSeconds > 0 ? (
                    <span className="block">
                      {formatDuration(row.excesoSeconds)}
                      {row.excesoByPeriod.length > 0 ? (
                        <span className="block text-[10px] leading-tight text-muted-foreground">
                          {row.excesoByPeriod
                            .map(
                              (entry) =>
                                `${entry.period === "morning" ? "Mañana" : "Tarde"} ${formatDuration(entry.seconds)}`,
                            )
                            .join(" · ")}
                        </span>
                      ) : null}
                    </span>
                  ) : (
                    "—"
                  )}
                </td>
                <td className="py-2 pr-4 text-right tabular-nums">{formatDuration(row.justSeconds)}</td>
                <td className="py-2 text-right font-medium tabular-nums">{formatDuration(row.netoSeconds)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t border-foreground/10 font-medium">
              <td className="py-2 pr-4" colSpan={4}>
                Total
              </td>
              <td className="py-2 pr-4 text-right tabular-nums">{formatDuration(totals.brutoSeconds)}</td>
              <td className="py-2 pr-4 text-right tabular-nums">
                {overlapSeconds > 0 ? formatDuration(overlapSeconds) : "—"}
              </td>
              <td className="py-2 pr-4 text-right tabular-nums">{formatDuration(totals.bacheSeconds)}</td>
              <td className="py-2 pr-4 text-right tabular-nums">{formatDuration(totals.excesoSeconds)}</td>
              <td className="py-2 pr-4 text-right tabular-nums">{formatDuration(totals.justSeconds)}</td>
              <td className="py-2 text-right tabular-nums">{formatDuration(totals.netoSeconds)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
      <p className="text-xs text-muted-foreground">
        Bruto por fila = unión de sus propios intervalos; el TOTAL es tiempo EFECTIVO, sin pisarse entre
        iniciativas: suma por iniciativa {formatDuration(brutoSumSeconds)}
        {overlapSeconds > 0 ? ` · solapado ${formatDuration(overlapSeconds)}` : ""} · efectivo{" "}
        {formatDuration(totals.brutoSeconds)}.
      </p>
    </>
  )
}
