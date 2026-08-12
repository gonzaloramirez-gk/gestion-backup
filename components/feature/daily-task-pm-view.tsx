"use client"

import { useMemo, useState, useTransition } from "react"
import { Loader2Icon, LockIcon } from "lucide-react"
import { toast } from "sonner"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { DailyTaskSummary } from "@/components/feature/daily-task-summary"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { getDaySummaryAction } from "@/lib/actions/daily-tasks"
import { todayISO } from "@/lib/domain/date"
import type { DaySummary } from "@/lib/services/daily-tasks"

/**
 * Vista PM de tareas diarias (spec 4.3): SOLO lectura con filtro por
 * célula. Sin controles de edición — el banco y las asignaciones los
 * manejan los supervisores.
 */
export function DailyTaskPmView({
  initialSummary,
  celulas,
  celulaByPerson,
}: {
  initialSummary: DaySummary
  celulas: string[]
  celulaByPerson: Record<string, string[]>
}) {
  const [date, setDate] = useState(initialSummary.assignDate || todayISO())
  const [summary, setSummary] = useState(initialSummary)
  const [celula, setCelula] = useState<string>("")
  const [isPending, startTransition] = useTransition()

  function load(nextDate: string) {
    if (!nextDate) return
    setDate(nextDate)
    startTransition(async () => {
      const result = await getDaySummaryAction(nextDate)
      if (result.ok) setSummary(result.data.summary)
      else toast.error(result.error)
    })
  }

  const filtered = useMemo(() => {
    if (!celula) return summary
    return {
      ...summary,
      assignments: summary.assignments.filter((row) => (celulaByPerson[row.personId] ?? []).includes(celula)),
    }
  }, [summary, celula, celulaByPerson])

  return (
    <div className="space-y-4">
      <AppleCard>
        <AppleCardHeader>
          <div>
            <AppleCardTitle className="flex items-center gap-2">
              <LockIcon className="size-4 text-muted-foreground" aria-hidden />
              Vista PM — solo lectura
            </AppleCardTitle>
            <AppleCardDescription>
              Podés filtrar por célula y navegar fechas. Las tareas y asignaciones las crean los supervisores.
            </AppleCardDescription>
          </div>
        </AppleCardHeader>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="pm-summary-date">Fecha</Label>
            <Input id="pm-summary-date" type="date" value={date} onChange={(e) => load(e.target.value)} />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="pm-celula-filter">Célula</Label>
            <Select
              value={celula}
              onValueChange={(value) => setCelula(value ?? "")}
              items={[{ value: "", label: "Todas" }, ...celulas.map((c) => ({ value: c, label: c }))]}
            >
              <SelectTrigger id="pm-celula-filter" aria-label="Célula" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="">Todas</SelectItem>
                {celulas.map((c) => (
                  <SelectItem key={c} value={c}>
                    {c}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        {isPending ? (
          <Loader2Icon className="size-4 motion-safe:animate-spin motion-reduce:animate-none text-muted-foreground" aria-hidden />
        ) : null}
      </AppleCard>

      <DailyTaskSummary summary={filtered} />
    </div>
  )
}
