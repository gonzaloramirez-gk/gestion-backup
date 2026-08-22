"use client"

/**
 * Formulario de solicitud/edición de vacaciones (VR-1..VR-4, VR-10).
 *
 * Calendar (react-day-picker) con SOLO lunes habilitados + selector de
 * bloques 1..max. El preview corre el rules engine (dominio puro, D8) en el
 * cliente: plan corregido por feriado (VR-2), cruce de mes (VR-4) y
 * solapamiento de célula (VR-5). La acción re-valida TODO server-side — el
 * preview es solo UX.
 */
import { useMemo, useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { Loader2Icon, TriangleAlertIcon } from "lucide-react"
import { toast } from "sonner"

import { Calendar } from "@/components/ui/calendar"
import { Button } from "@/components/ui/button"
import { editVacationAction, requestVacationAction } from "@/lib/actions/vacations"
import { ENABLED_MONTHS, planVacationBlock, validateVacationRequest, type VacationIssue } from "@/lib/domain/vacations"
import { todayISO } from "@/lib/domain/date"
import { cn } from "@/lib/utils"
import { es } from "date-fns/locale"

export type VacationFormProps = {
  memberId: string
  memberName: string
  cellName: string
  config: { seniorityYears: number; maxBlocks: number }
  /** Fechas feriadas (YYYY-MM-DD) — del cache/override/fallback. */
  holidays: string[]
  /** Solicitudes activas de la célula (pre-check de solapamiento). */
  cellRanges: Array<{ start: string; end: string }>
  /** Modo edición: reutiliza el mismo picker (D10 — re-aprobación). */
  mode?: "create" | "edit"
  requestId?: string
  initialStartDate?: string
  initialBlocks?: number
}

function formatDate(dateISO: string): string {
  const [y, m, d] = dateISO.split("-").map(Number)
  return new Date(y, m - 1, d).toLocaleDateString("es-AR", { weekday: "long", day: "numeric", month: "long" })
}

function isMonday(date: Date): boolean {
  return date.getDay() === 1
}

function monthOf(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`
}

/** Issues del preview: errores (bloquean) y warnings (avisan, no bloquean). */
function IssueList({ issues }: { issues: VacationIssue[] }) {
  if (issues.length === 0) return null
  return (
    <ul className="space-y-1.5">
      {issues.map((issue) => (
        <li
          key={issue.code + issue.message}
          className={cn(
            "flex items-start gap-2 rounded-lg px-2.5 py-1.5 text-xs",
            issue.severity === "error"
              ? "bg-red-500/10 text-red-700 dark:text-red-300"
              : "bg-amber-500/10 text-amber-700 dark:text-amber-300",
          )}
        >
          <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span>{issue.message}</span>
        </li>
      ))}
    </ul>
  )
}

export function VacationRequestForm({
  memberId,
  memberName,
  cellName,
  config,
  holidays,
  cellRanges,
  mode = "create",
  requestId,
  initialStartDate,
  initialBlocks = 2,
}: VacationFormProps) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const today = todayISO()

  // En edición, el inicio guardado puede ser un martes/miércoles corrido por
  // feriado: se restaura el LUNES ANCLA de esa semana para el picker.
  const [startDate, setStartDate] = useState<Date | undefined>(() => {
    if (!initialStartDate) return undefined
    const [y, m, d] = initialStartDate.split("-").map(Number)
    const date = new Date(y, m - 1, d)
    const offset = (date.getDay() + 6) % 7
    date.setDate(date.getDate() - offset)
    return date
  })
  const [blocks, setBlocks] = useState(initialBlocks)

  const holidaysSet = useMemo(() => new Set(holidays), [holidays])

  const startIso = startDate ? `${startDate.getFullYear()}-${String(startDate.getMonth() + 1).padStart(2, "0")}-${String(startDate.getDate()).padStart(2, "0")}` : null

  const preview = useMemo(() => {
    if (!startIso) return null
    return validateVacationRequest({
      startDate: startIso,
      blocks,
      config,
      cellRanges,
      holidays: holidaysSet,
      today,
    })
  }, [startIso, blocks, config, cellRanges, holidaysSet, today])

  const plan = useMemo(() => {
    if (!startIso) return null
    return planVacationBlock(startIso, blocks, holidaysSet)
  }, [startIso, blocks, holidaysSet])

  const errors = preview?.issues.filter((issue) => issue.severity === "error") ?? []
  const canSubmit = Boolean(startDate) && errors.length === 0 && !isPending

  function submit() {
    if (!startIso || !canSubmit) return
    startTransition(async () => {
      const input = { memberId, startDate: startIso, blocks }
      const result =
        mode === "edit" && requestId
          ? await editVacationAction(requestId, input)
          : await requestVacationAction(input)
      if (result.ok) {
        toast.success(mode === "edit" ? "Solicitud actualizada — vuelve a quedar en revisión." : "Solicitud enviada.")
        router.refresh()
      } else {
        toast.error(result.error)
      }
    })
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium text-foreground">
          {mode === "edit" ? `Editar pedido de ${memberName}` : `Pedir vacaciones (${cellName})`}
        </p>
        <p className="text-xs text-muted-foreground">Bloques de 7 días, de lunes a domingo.</p>
      </div>

      <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
        <Calendar
          mode="single"
          selected={startDate}
          onSelect={setStartDate}
          locale={es}
          disabled={(date) =>
            !isMonday(date) ||
            date < new Date(`${today}T00:00:00`) ||
            !ENABLED_MONTHS.includes(monthOf(date) as (typeof ENABLED_MONTHS)[number])
          }
          className="rounded-xl ring-1 ring-foreground/5"
          aria-label="Elegir lunes de inicio de las vacaciones"
        />

        <div className="min-w-0 flex-1 space-y-3">
          <div>
            <p className="mb-1.5 text-xs font-medium text-muted-foreground">Duración</p>
            <div className="flex flex-wrap gap-1.5">
              {Array.from({ length: config.maxBlocks }, (_, i) => i + 1).map((value) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setBlocks(value)}
                  aria-pressed={blocks === value}
                  className={cn(
                    "rounded-full px-3 py-1.5 text-xs font-medium transition-colors",
                    blocks === value
                      ? "bg-foreground text-background shadow-sm"
                      : "bg-foreground/5 text-muted-foreground hover:bg-foreground/10 hover:text-foreground",
                  )}
                >
                  {value} {value === 1 ? "bloque" : "bloques"} ({value * 7} días)
                </button>
              ))}
            </div>
          </div>

          {plan && startIso ? (
            <div className="space-y-2 rounded-xl bg-muted/40 p-3 text-sm">
              <p className="font-medium text-foreground">
                {formatDate(plan.startDate)} → {formatDate(plan.endDate)}
              </p>
              <p className="text-xs text-muted-foreground">
                Reincorporación: {formatDate(plan.reintegrationDate)}
              </p>
              {plan.correction ? (
                <p className="text-xs text-amber-700 dark:text-amber-300">
                  {plan.correction.holidayDates.length > 1
                    ? "Lunes y martes feriados: el bloque arranca el miércoles."
                    : "Lunes feriado: el bloque arranca el martes."}{" "}
                  El feriado no consume días.
                </p>
              ) : null}
              {preview ? <IssueList issues={preview.issues} /> : null}
            </div>
          ) : (
            <p className="rounded-xl bg-muted/40 p-3 text-xs text-muted-foreground">
              Elegí un lunes para ver el plan de tu bloque.
            </p>
          )}

          <Button type="button" onClick={submit} disabled={!canSubmit} className="cursor-pointer gap-1.5">
            {isPending ? <Loader2Icon className="size-4 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden /> : null}
            {mode === "edit" ? "Guardar cambios" : "Enviar solicitud"}
          </Button>
        </div>
      </div>
    </div>
  )
}