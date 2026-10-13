/**
 * Tabla por usuario (/analytics, S4/S5/S6): Inicio · Fin · Bruto · Bache ·
 * Justificado · Neto. Server-render: los números ya vienen calculados por el
 * service (histórico completo en la iniciativa).
 */
import { formatDuration } from "@/components/feature/seguimiento/format"
import { formatSecondsOfDayHm } from "@/lib/domain/initiative-times"
import type { InitiativeTimesUserRow } from "@/lib/services/initiative-times"

export function InitiativeTimesTable({ rows }: { rows: InitiativeTimesUserRow[] }) {
  if (rows.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        Sin usuarios con datos para esta iniciativa (y célula) todavía — se completa con el próximo sync.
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
            <th className="py-2 pr-4 text-right font-medium">Bruto</th>
            <th className="py-2 pr-4 text-right font-medium">Bache</th>
            <th className="py-2 pr-4 text-right font-medium">Justificado</th>
            <th className="py-2 text-right font-medium">Neto</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-foreground/5">
          {rows.map((row) => (
            <tr key={`${row.memberId || row.personId || row.userKey}`}>
              <td className="py-2 pr-4">
                <span className="font-medium">{row.displayName}</span>
                {row.celula ? (
                  <span className="ml-2 text-xs text-muted-foreground">{row.celula}</span>
                ) : null}
              </td>
              <td className="py-2 pr-4 tabular-nums">{formatSecondsOfDayHm(row.startSeconds)}</td>
              <td className="py-2 pr-4 tabular-nums">{formatSecondsOfDayHm(row.endSeconds)}</td>
              <td className="py-2 pr-4 text-right tabular-nums">{formatDuration(row.brutoSeconds)}</td>
              <td className="py-2 pr-4 text-right tabular-nums">{formatDuration(row.bacheSeconds)}</td>
              <td className="py-2 pr-4 text-right tabular-nums">{formatDuration(row.justSeconds)}</td>
              <td className="py-2 text-right font-medium tabular-nums">{formatDuration(row.netoSeconds)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
