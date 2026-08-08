import Link from "next/link"
import { ArrowRightIcon } from "lucide-react"

import { AppleCard } from "@/components/feature/card"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import type { PmOverviewRow } from "@/lib/services/pm"
import { cn } from "@/lib/utils"

type PmOverviewTableProps = {
  rows: PmOverviewRow[]
}

/**
 * Vista comparativa del PM: una fila por supervisor con el estado de sus
 * planillas (tareas, errores de sync) y de sus objetivos activos (cantidad,
 * atrasados, cumplimiento promedio). Clic en el supervisor → drill-down.
 */
export function PmOverviewTable({ rows }: PmOverviewTableProps) {
  return (
    <AppleCard>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Supervisor</TableHead>
            <TableHead>Célula</TableHead>
            <TableHead>Miembros</TableHead>
            <TableHead className="text-right">Tareas con planilla</TableHead>
            <TableHead className="text-right">Sync con error</TableHead>
            <TableHead className="text-right">Objetivos activos</TableHead>
            <TableHead className="text-right">Atrasados</TableHead>
            <TableHead className="text-right">Cumplimiento promedio</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.userId}>
              <TableCell>
                <Link
                  href={`/pm/${row.userId}`}
                  aria-label={`Ver equipo de ${row.username}`}
                  className="group inline-flex items-center gap-1.5 font-medium text-foreground transition-colors hover:text-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  {row.username}
                  <ArrowRightIcon
                    className="size-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5"
                    aria-hidden
                  />
                </Link>
              </TableCell>
              <TableCell className="text-muted-foreground">{row.celula || "Sin célula"}</TableCell>
              <TableCell className="tabular-nums">
                {row.memberCount}
                <span className="text-muted-foreground"> · {row.activeMemberCount} activos</span>
              </TableCell>
              <TableCell className="text-right tabular-nums">{row.tasksWithSheet}</TableCell>
              <TableCell
                className={cn(
                  "text-right tabular-nums",
                  row.tasksWithError > 0 && "font-semibold text-red-700 dark:text-red-400",
                )}
              >
                {row.tasksWithError}
              </TableCell>
              <TableCell className="text-right tabular-nums">{row.goalCount}</TableCell>
              <TableCell
                className={cn(
                  "text-right tabular-nums",
                  row.goalsBehind > 0 && "font-semibold text-amber-700 dark:text-amber-400",
                )}
              >
                {row.goalsBehind}
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {row.avgProgress === null ? (
                  <span className="text-muted-foreground">—</span>
                ) : (
                  `${row.avgProgress}%`
                )}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </AppleCard>
  )
}
