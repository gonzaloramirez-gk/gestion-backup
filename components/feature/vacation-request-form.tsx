"use client"

/**
 * Formulario de solicitud/edición de vacaciones multi-bloque (VR-1..VR-4,
 * VR-10): UN pedido con 1..max_blocks bloques de 7 días, consecutivos o
 * salteados (regla confirmada).
 *
 * Calendar (react-day-picker) con SOLO lunes habilitados: cada lunes elegido
 * agrega/remueve un bloque (hasta config.maxBlocks). El preview corre el
 * rules engine (dominio puro, D8) en el cliente: plan corregido por feriado
 * (VR-2), meses/cruce (VR-4), solapamiento de célula (VR-5) y solapamiento
 * entre bloques del mismo pedido. La acción re-valida TODO server-side — el
 * preview es solo UX.
 */
import { useMemo, useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { Loader2Icon, PlusIcon, TriangleAlertIcon } from "lucide-react"
import { toast } from "sonner"

import { Calendar } from "@/components/ui/calendar"
import { Button } from "@/components/ui/button"
import { editVacationAction, requestVacationAction } from "@/lib/actions/vacations"
import { ENABLED_MONTHS, mondayOf, shortDate, validateVacationRequest, type VacationIssue } from "@/lib/domain/vacations"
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
  /** Bloques activos de la célula (pre-check de solapamiento). */
  cellRanges: Array<{ start: string; end: string }>
  /** Modo edición: reutiliza el mismo picker (D10 — re-aprobación). */
  mode?: "create" | "edit"
  requestId?: string
  /** Bloques actuales (starts corregidos) — se restauran a su lunes ancla. */
  initialBlocks?: Array<{ startDate: string; endDate: string }>
}

function isMonday(date: Date): boolean {
  return date.getDay() === 1
}

function monthOf(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`
}

function isoOf(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
}

function formatLong(dateISO: string): string {
  const [y, m, d] = dateISO.split("-").map(Number)
  return new Date(y, m - 1, d).toLocaleDateString("es-AR", { weekday: "long", day: "numeric", month: "long" })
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
  initialBlocks,
}: VacationFormProps) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const today = todayISO()

  // Bloques elegidos: lunes ANCLA (ISO). En edición se restauran los lunes de
  // los starts guardados (que pueden ser martes/miércoles corridos por feriado).
  const [selected, setSelected] = useState<string[]>(() =>
    (initialBlocks ?? []).map((block) => mondayOf(block.startDate)),
  )

  const holidaysSet = useMemo(() => new Set(holidays), [holidays])
  const atMax = selected.length >= config.maxBlocks

  const preview = useMemo(
    () =>
      validateVacationRequest({
        blocks: selected.map((startDate) => ({ startDate })),
        config,
        cellRanges,
        holidays: holidaysSet,
        today,
      }),
    [selected, config, cellRanges, holidaysSet, today],
  )

  const errors = preview?.issues.filter((issue) => issue.severity === "error") ?? []
  const canSubmit = selected.length >= 1 && errors.length === 0 && !isPending

  function toggle(date: Date) {
    const iso = isoOf(date)
    setSelected((prev) =>
      prev.includes(iso)
        ? prev.filter((item) => item !== iso)
        : prev.length >= config.maxBlocks
          ? prev
          : [...prev, iso].sort(),
    )
  }

  function submit() {
    if (!canSubmit) return
    startTransition(async () => {
      const input = { memberId, blocks: selected.map((startDate) => ({ startDate })) }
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
        <p className="text-xs text-muted-foreground">
          Bloques de 7 días (lun→dom), consecutivos o salteados. Máx {config.maxBlocks}.
        </p>
      </div>

      <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
        <Calendar
          mode="single"
          selected={undefined}
          onSelect={(date) => {
            if (date) toggle(date)
          }}
          locale={es}
          disabled={(date) =>
            !isMonday(date) ||
            date < new Date(`${today}T00:00:00`) ||
            !ENABLED_MONTHS.includes(monthOf(date) as (typeof ENABLED_MONTHS)[number]) ||
            (atMax && !selected.includes(isoOf(date)))
          }
          className="rounded-xl ring-1 ring-foreground/5"
          aria-label="Elegir lunes de inicio de cada bloque de vacaciones"
        />

        <div className="min-w-0 flex-1 space-y-3">
          <div>
            <p className="mb-1.5 text-xs font-medium text-muted-foreground">
              Bloques elegidos ({selected.length}/{config.maxBlocks})
            </p>
            {selected.length === 0 ? (
              <p className="rounded-xl bg-muted/40 p-3 text-xs text-muted-foreground">
                Tocá uno o más lunes en el calendario para armar tu pedido.
              </p>
            ) : (
              <ul className="flex flex-wrap gap-1.5">
                {selected.map((startDate, index) => (
                  <li key={startDate}>
                    <button
                      type="button"
                      onClick={() => setSelected((prev) => prev.filter((item) => item !== startDate))}
                      className="inline-flex items-center gap-1.5 rounded-full bg-foreground/5 py-1 pr-2 pl-3 text-xs font-medium text-foreground transition-colors hover:bg-foreground/10"
                      aria-label={`Quitar bloque ${index + 1} (${formatLong(startDate)})`}
                    >
                      <PlusIcon className="size-3 rotate-45" aria-hidden />
                      Bloque {index + 1}: {shortDate(startDate)}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {preview && selected.length > 0 ? (
            <div className="space-y-2.5 rounded-xl bg-muted/40 p-3 text-sm">
              {preview.plans.map((plan, index) => (
                <div key={plan.startDate} className="space-y-0.5">
                  <p className="font-medium text-foreground">
                    Bloque {index + 1}: {formatLong(plan.startDate)} → {formatLong(plan.endDate)}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Reincorporación: {formatLong(plan.reintegrationDate)}
                  </p>
                  {plan.correction ? (
                    <p className="text-xs text-amber-700 dark:text-amber-300">
                      {plan.correction.holidayDates.length > 1
                        ? "Lunes y martes feriados: el bloque arranca el miércoles."
                        : "Lunes feriado: el bloque arranca el martes."}{" "}
                      El feriado no consume días.
                    </p>
                  ) : null}
                </div>
              ))}
              <IssueList issues={preview.issues} />
            </div>
          ) : null}

          <Button type="button" onClick={submit} disabled={!canSubmit} className="cursor-pointer gap-1.5">
            {isPending ? <Loader2Icon className="size-4 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden /> : null}
            {mode === "edit" ? "Guardar cambios" : "Enviar solicitud"}
          </Button>
        </div>
      </div>
    </div>
  )
}