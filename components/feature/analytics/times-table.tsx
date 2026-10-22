/**
 * Tabla por usuario (/analytics, S4/S5/S6/S9): Inicio · Fin · Días · Bruto ·
 * Bache · Justificado · Neto, con fila de totales. Server-render: los números
 * ya vienen calculados por el service para el rango seleccionado.
 */
import { PersonAvatar } from "@/components/feature/person-avatar"
import { formatDuration } from "@/components/feature/seguimiento/format"
import { formatSecondsOfDayHm, type InitiativeTimeTotals } from "@/lib/domain/initiative-times"
import type { InitiativeTimesUserRow } from "@/lib/services/initiative-times"

export function InitiativeTimesTable({
  rows,
  totals,
}: {
  rows: InitiativeTimesUserRow[]
  totals: InitiativeTimeTotals
}) {
  if (rows.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        Sin usuarios con datos para esta iniciativa (y célula) en el rango — probá otro rango o esperá al próximo sync.
      </p>
    )
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-foreground/10 text-left text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            <th className="py-2 pr-4 font-medium">Usuario</th>
            <th className="py-2 pr-4 font-medium">Inicio</th>
            <th className="py-2 pr-4 font-medium">Fin</th>
            <th className="py-2 pr-4 text-right font-medium">Días</th>
            <th className="py-2 pr-4 text-right font-medium">Bruto</th>
            <th className="py-2 pr-4 text-right font-medium">Pausas</th>
            <th className="py-2 pr-4 text-right font-medium">Bache</th>
            <th className="py-2 pr-4 text-right font-medium">Exceso</th>
            <th className="py-2 pr-4 text-right font-medium">Justificado</th>
            <th className="py-2 text-right font-medium">Neto</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-foreground/5">
          {rows.map((row) => (
            <tr key={`${row.memberId || row.personId || row.userKey}`}>
              <td className="py-2 pr-4">
                <span className="flex items-center gap-2">
                  <PersonAvatar
                    name={row.displayName}
                    picture={row.picture}
                    className="size-7 text-[10px]"
                  />
                  <span className="font-medium">{row.displayName}</span>
                  {row.celula ? (
                    <span className="text-xs text-muted-foreground">{row.celula}</span>
                  ) : null}
                </span>
              </td>
              <td className="py-2 pr-4 tabular-nums">{formatSecondsOfDayHm(row.startSeconds)}</td>
              <td className="py-2 pr-4 tabular-nums">{formatSecondsOfDayHm(row.endSeconds)}</td>
              <td className="py-2 pr-4 text-right tabular-nums">{row.days}</td>
              <td className="py-2 pr-4 text-right tabular-nums">{formatDuration(row.brutoSeconds)}</td>
              <td className="py-2 pr-4 text-right tabular-nums text-muted-foreground">
                {row.pausasSeconds > 0 ? `−${formatDuration(row.pausasSeconds)}` : "—"}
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
            <td className="py-2 pr-4 text-right tabular-nums text-muted-foreground">
              {totals.pausasSeconds > 0 ? `−${formatDuration(totals.pausasSeconds)}` : "—"}
            </td>
            <td className="py-2 pr-4 text-right tabular-nums">{formatDuration(totals.bacheSeconds)}</td>
            <td className="py-2 pr-4 text-right tabular-nums">{formatDuration(totals.excesoSeconds)}</td>
            <td className="py-2 pr-4 text-right tabular-nums">{formatDuration(totals.justSeconds)}</td>
            <td className="py-2 text-right tabular-nums">{formatDuration(totals.netoSeconds)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  )
}
