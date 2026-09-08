"use client"

/**
 * /guaridas — tablero de guaridas de finde.
 *
 * Estructura (server-first + isla client para el board):
 *  - Tabla de CANDIDATOS: una fila por persona; columnas "Aplica sábado" /
 *    "Aplica domingo" (los que aplicaron a ambos quedan en la misma fila,
 *    marcados en ambas). Color de sugerencia: verde = trabajó el finde
 *    pasado (weekend_assignments real), gris = no.
 *  - Dos columnas de armado (Sábado / Domingo) con cupo configurable:
 *    arrastrás el chip del candidato a la columna. Guardar persiste.
 *  - Canal de Slack sin vincular → vínculo manual (mismo patrón que
 *    /seguimiento).
 *  - Realtime: cursors + presencia vía Soketi (ver use-guaridas-realtime);
 *    fallback a polling si no está configurado.
 */
import { useMemo, useRef, useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import Link from "next/link"
import {
  DndContext,
  PointerSensor,
  useSensor,
  useSensors,
  useDraggable,
  useDroppable,
  type DragEndEvent,
} from "@dnd-kit/core"
import { toast } from "sonner"
import { ChevronDownIcon, RefreshCwIcon, SaveIcon, UserPlusIcon } from "lucide-react"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { cn } from "@/lib/utils"
import {
  rescanGuaridasAction,
  linkSlackPersonAction,
  setQuotaAction,
  saveGuaridasAction,
  editPollDatesAction,
  setWeekendChannelAction,
  addGuaridasCandidateAction,
  removeGuaridasCandidateAction,
} from "@/lib/actions/guaridas"
import { useGuardenRealtime } from "./use-guaridas-realtime"

export type GuaridasCandidate = {
  /** personId resuelto, o null (sin vincular). */
  personId: string | null
  displayName: string
  slackUserId: string
  choice: "both" | "saturday" | "sunday" | "none" | "conflict"
  conflict: boolean
  workedLastWeekend: boolean
}

export type GuaridasCell = { celula: string; channelId: string }

export type GuaridasBoardProps = {
  celulas: GuaridasCell[]
  selectedCelula: string
  /** Poll de la célula seleccionada (null = sin encuesta escaneada). */
  poll: {
    id: string
    saturdayDate: string | null
    sundayDate: string | null
    scannedAt: string
  } | null
  candidates: GuaridasCandidate[]
  quotas: { saturday: number; sunday: number }
  initialAssignments: { saturday: string[]; sunday: string[] }
  linkTargets: Array<{ personId: string; displayName: string; celula: string | null }>
  viewer: { id: string; name: string }
  scanSummary: string | null
  /** Fechas efectivas del finde (encuesta, ?sab/?dom o próximo sábado). */
  dates: { saturday: string; sunday: string }
  /** true = hay encuesta de Slack escaneada; false = modo manual. */
  hasPoll: boolean
  /** personIds agregados a mano (muestra × para quitar). */
  manualPersonIds: string[]
}

const CHOICE_LABEL: Record<GuaridasCandidate["choice"], string> = {
  both: "Ambos días",
  saturday: "Solo sábado",
  sunday: "Solo domingo",
  none: "Ningún día",
  conflict: "Reacción conflictiva",
}

const MANUAL_CHOICES = [
  { value: "both", label: "Ambos días" },
  { value: "saturday", label: "Solo sábado" },
  { value: "sunday", label: "Solo domingo" },
  { value: "none", label: "Ninguno (suplente)" },
] as const

function toSlug(celula: string): string {
  return celula.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") || "general"
}

/** Chip arrastrable de un candidato. */
function CandidateChip({
  personId,
  name,
  workedLastWeekend,
  onRemove,
  removable,
}: {
  personId: string | null
  name: string
  workedLastWeekend: boolean
  onRemove?: () => void
  removable?: boolean
}) {
  const id = `cand:${personId ?? name}`
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id })
  return (
    <div
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      className={cn(
        "flex cursor-grab touch-none items-center gap-1.5 rounded-full border border-foreground/10 bg-background py-1 pl-2 pr-2.5 text-sm shadow-xs transition-colors hover:bg-muted/50",
        isDragging && "opacity-40",
      )}
    >
      <span
        aria-label={workedLastWeekend ? "Trabajó el finde pasado" : "No trabajó el finde pasado"}
        title={workedLastWeekend ? "Trabajó el finde pasado" : "No trabajó el finde pasado"}
        className={cn(
          "size-2 shrink-0 rounded-full",
          workedLastWeekend ? "bg-emerald-500 dark:bg-emerald-400" : "bg-muted-foreground/30",
        )}
      />
      <span className="truncate">{name}</span>
      {removable && onRemove ? (
        <button
          type="button"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={onRemove}
          aria-label={`Quitar a ${name}`}
          className="ml-0.5 rounded-full px-1 text-xs text-muted-foreground hover:text-destructive"
        >
          ×
        </button>
      ) : null}
    </div>
  )
}

/** Columna de armado (Sábado o Domingo) con cupo — filas marcadas. */
function DayColumn({
  date,
  label,
  assigned,
  quota,
  candidatesById,
  onQuotaChange,
  onRemove,
  children,
}: {
  date: string
  label: string
  assigned: string[]
  quota: number
  candidatesById: Map<string, GuaridasCandidate>
  onQuotaChange: (slots: number) => void
  onRemove: (personId: string) => void
  children?: React.ReactNode
}) {
  const { setNodeRef, isOver } = useDroppable({ id: `drop:${date}` })
  const full = assigned.length >= quota
  const slots = Math.max(quota, 3)
  const visible = assigned.slice(0, slots)
  const overflow = assigned.slice(slots)
  return (
    <div
      ref={setNodeRef}
      className={cn(
        "flex min-h-40 flex-1 flex-col gap-2 rounded-2xl border border-dashed p-3 transition-colors",
        isOver ? "border-foreground/40 bg-muted/60" : "border-foreground/15",
        full && "border-solid border-emerald-500/40 bg-emerald-500/5",
      )}
      data-date={date}
    >
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-semibold text-foreground">{label}</p>
        <Badge variant={full ? "default" : "outline"} className="tabular-nums">
          {assigned.length}/{quota}
        </Badge>
      </div>
      <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
        Cupo
        <Input
          type="number"
          min={0}
          max={30}
          defaultValue={quota}
          onChange={(event) => onQuotaChange(Number(event.target.value))}
          className="h-7 w-16"
          aria-label={`Cupo de ${label}`}
        />
      </label>
      <div className="flex flex-1 flex-col gap-1.5">
        {Array.from({ length: slots }).map((_, index) => {
          const key = visible[index]
          if (key) {
            const candidate = candidatesById.get(key)
            return (
              <CandidateChip
                key={key}
                personId={key.startsWith("p:") ? key.slice(2) : null}
                name={candidate?.displayName ?? key.slice(2)}
                workedLastWeekend={candidate?.workedLastWeekend ?? false}
                removable
                onRemove={() => onRemove(key)}
              />
            )
          }
          return (
            <div
              key={`slot-${date}-${index}`}
              className="h-9 rounded-xl border border-dashed border-foreground/15 bg-muted/20 flex items-center justify-center text-xs text-muted-foreground"
            >
              — arrastra acá —
            </div>
          )
        })}
        {overflow.length > 0 ? (
          <div className="flex max-h-32 flex-col gap-1.5 overflow-auto border-t border-foreground/5 pt-2">
            {overflow.map((key) => {
              const candidate = candidatesById.get(key)
              return (
                <CandidateChip
                  key={key}
                  personId={key.startsWith("p:") ? key.slice(2) : null}
                  name={candidate?.displayName ?? key.slice(2)}
                  workedLastWeekend={candidate?.workedLastWeekend ?? false}
                  removable
                  onRemove={() => onRemove(key)}
                />
              )
            })}
          </div>
        ) : null}
      </div>
      {children}
    </div>
  )
}

export function GuaridasBoard(props: GuaridasBoardProps) {
  const router = useRouter()
  const { poll, candidates, viewer } = props
  const [pending, startTransition] = useTransition()
  const [quotaSab, setQuotaSab] = useState(props.quotas.saturday)
  const [quotaDom, setQuotaDom] = useState(props.quotas.sunday)
  const [sabKeys, setSabKeys] = useState<string[]>(props.initialAssignments.saturday)
  const [domKeys, setDomKeys] = useState<string[]>(props.initialAssignments.sunday)
  const [dirty, setDirty] = useState(false)
  const boardRef = useRef<HTMLDivElement | null>(null)
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }))
  const [manualChoice, setManualChoice] = useState("both")
  const [manualPersonId, setManualPersonId] = useState("")
  const [manualQuery, setManualQuery] = useState("")
  const [manualOpen, setManualOpen] = useState(false)

  const saturdayDate = props.dates.saturday
  const sundayDate = props.dates.sunday

  const realtime = useGuardenRealtime({
    channelSlug: toSlug(props.selectedCelula),
    currentUserId: viewer.id,
    currentUserName: viewer.name,
    containerRef: boardRef,
  })

  const candidatesById = useMemo(() => {
    const map = new Map<string, GuaridasCandidate>()
    for (const candidate of candidates) {
      const key = candidate.personId ? `p:${candidate.personId}` : `s:${candidate.slackUserId}`
      map.set(key, candidate)
    }
    return map
  }, [candidates])

  const unlinked = candidates.filter((candidate) => candidate.personId === null)
  const [linkChoice, setLinkChoice] = useState<Record<string, string>>({})

  function handleDragEnd(event: DragEndEvent) {
    const overId = event.over?.id ? String(event.over.id) : null
    if (!overId?.startsWith("drop:")) return
    const targetDate = overId.slice(5)
    const activeId = String(event.active.id)
    const key = activeId.startsWith("cand:") ? activeId.slice(5) : activeId
    setSabKeys((current) => current.filter((id) => id !== key))
    setDomKeys((current) => current.filter((id) => id !== key))
    if (saturdayDate && targetDate === saturdayDate) {
      setSabKeys((current) => (current.includes(key) ? current : [...current, key]))
    } else if (sundayDate && targetDate === sundayDate) {
      setDomKeys((current) => (current.includes(key) ? current : [...current, key]))
    }
    setDirty(true)
  }

  function handleSave() {
    const payload: Array<{ date: string; personIds: string[] }> = []
    if (saturdayDate) {
      payload.push({
        date: saturdayDate,
        personIds: sabKeys.flatMap((key) => (key.startsWith("p:") ? [key.slice(2)] : [])),
      })
    }
    if (sundayDate) {
      payload.push({
        date: sundayDate,
        personIds: domKeys.flatMap((key) => (key.startsWith("p:") ? [key.slice(2)] : [])),
      })
    }
    startTransition(async () => {
      const result = await saveGuaridasAction(payload)
      if (result.ok) {
        toast.success("Decisiones guardadas")
        setDirty(false)
        realtime.notifySaved()
        router.refresh()
      } else {
        toast.error(result.error ?? "No se pudo guardar")
      }
    })
  }

  function handleQuotaChange(date: string, slots: number) {
    if (!Number.isFinite(slots)) return
    if (date === saturdayDate) setQuotaSab(slots)
    else setQuotaDom(slots)
    startTransition(async () => {
      const result = await setQuotaAction(date, slots)
      if (!result.ok) toast.error(result.error ?? "Cupo inválido")
      else router.refresh()
    })
  }

  const normalizedManualQuery = manualQuery.trim().toLowerCase()
  const visibleManualTargets =
    normalizedManualQuery === ""
      ? props.linkTargets
      : props.linkTargets.filter(
          (target) =>
            target.displayName.toLowerCase().includes(normalizedManualQuery) ||
            (target.celula ?? "").toLowerCase().includes(normalizedManualQuery),
        )
  const selectedManualTarget = props.linkTargets.find((target) => target.personId === manualPersonId) ?? null

  function handleAddManual() {
    if (!manualPersonId) {
      toast.error("Elegí una persona")
      return
    }
    startTransition(async () => {
      const result = await addGuaridasCandidateAction(props.selectedCelula, manualPersonId, manualChoice)
      if (result.ok) toast.success("Candidato agregado")
      else toast.error(result.error ?? "No se pudo agregar")
      router.refresh()
    })
  }

  function handleRemoveManual(personId: string) {
    startTransition(async () => {
      const result = await removeGuaridasCandidateAction(props.selectedCelula, personId)
      if (!result.ok) toast.error(result.error ?? "No se pudo quitar")
      router.refresh()
    })
  }

  function handleRescan() {
    startTransition(async () => {
      const result = await rescanGuaridasAction()
      if (result.ok) toast.success(`Re-escaneo listo — ${result.summary ?? ""}`)
      else toast.error(result.error ?? "No se pudo re-escanear")
      router.refresh()
    })
  }

  function handleLink(slackUserId: string) {
    const personId = linkChoice[slackUserId]
    if (!personId) {
      toast.error("Elegí a quién vincular")
      return
    }
    startTransition(async () => {
      const result = await linkSlackPersonAction(slackUserId, personId)
      if (result.ok) toast.success("Vinculado")
      else toast.error(result.error ?? "No se pudo vincular")
      router.refresh()
    })
  }

  function handlePollDates(pollSaturday: string, pollSunday: string) {
    if (!poll) return
    startTransition(async () => {
      const result = await editPollDatesAction(poll.id, pollSaturday || null, pollSunday || null)
      if (result.ok) toast.success("Fechas actualizadas")
      else toast.error(result.error ?? "No se pudieron actualizar")
      router.refresh()
    })
  }
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {props.celulas.map((cell) => {
            const active = cell.celula === props.selectedCelula
            return (
              <Link
                key={cell.celula}
                href={`/guaridas?celula=${encodeURIComponent(cell.celula)}`}
                className={cn(
                  "rounded-full px-3 py-1.5 text-sm font-medium transition-colors",
                  active
                    ? "bg-foreground text-background"
                    : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground",
                )}
              >
                {cell.celula}
              </Link>
            )
          })}
        </div>
        <div className="flex items-center gap-2">
          <span
            title={
              realtime.status === "live"
                ? "En vivo — cursors y presencia activos"
                : "Modo básico — el tablero funciona, sin cursors"
            }
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium",
              realtime.status === "live"
                ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                : "bg-muted text-muted-foreground",
            )}
          >
            <span
              className={cn(
                "size-1.5 rounded-full",
                realtime.status === "live" ? "bg-emerald-500" : "bg-muted-foreground/50",
              )}
            />
            {realtime.status === "live" ? "En vivo" : "Modo básico"}
          </span>
          {realtime.members.length > 0 ? (
            <span
              className="flex -space-x-1.5"
              title={`Mirando ahora: ${realtime.members.map((m) => m.name).join(", ")}`}
            >
              {realtime.members.slice(0, 5).map((member) => (
                <span
                  key={member.id}
                  className="flex size-6 items-center justify-center rounded-full border border-background bg-foreground/10 text-[9px] font-semibold text-foreground"
                >
                  {member.name.slice(0, 2).toUpperCase()}
                </span>
              ))}
            </span>
          ) : null}
          <Button type="button" variant="outline" size="sm" onClick={handleRescan} disabled={pending}>
            <RefreshCwIcon className={cn("size-3.5", pending && "animate-spin")} aria-hidden />
            Re-escanear
          </Button>
          <Button type="button" size="sm" onClick={handleSave} disabled={pending || !dirty}>
            <SaveIcon className="size-3.5" aria-hidden />
            {pending ? "Guardando…" : "Guardar decisiones"}
          </Button>
        </div>
      </div>

      {props.scanSummary ? (
        <p className="text-xs text-muted-foreground">Último scan: {props.scanSummary}</p>
      ) : null}

      {poll && (!saturdayDate || !sundayDate) ? (
        <AppleCard>
          <AppleCardHeader>
            <div>
              <AppleCardTitle>Fechas de la encuesta</AppleCardTitle>
              <AppleCardDescription>
                No se pudieron leer del texto — cargalas a mano para habilitar el armado.
              </AppleCardDescription>
            </div>
          </AppleCardHeader>
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(event) => {
              event.preventDefault()
              const form = new FormData(event.currentTarget)
              handlePollDates(String(form.get("sab") ?? ""), String(form.get("dom") ?? ""))
            }}
          >
            <div className="space-y-1.5">
              <Label htmlFor="guaridas-sab" className="text-xs text-muted-foreground">
                Sábado
              </Label>
              <Input type="date" id="guaridas-sab" name="sab" defaultValue={saturdayDate} className="w-40" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="guaridas-dom" className="text-xs text-muted-foreground">
                Domingo
              </Label>
              <Input type="date" id="guaridas-dom" name="dom" defaultValue={sundayDate} className="w-40" />
            </div>
            <Button type="submit" size="sm" disabled={pending}>
              Guardar fechas
            </Button>
          </form>
        </AppleCard>
      ) : null}

      <div ref={boardRef} onMouseMove={realtime.handleMouseMove} className="relative">
        {/* Cursors remotos (solo modo live). */}
        {realtime.status === "live"
          ? [...realtime.remoteCursors.entries()].map(([id, cursor]) => {
              const member = realtime.members.find((m) => m.id === id)
              return (
                <span
                  key={id}
                  className="pointer-events-none absolute z-20 text-xs font-medium text-foreground"
                  style={{ left: cursor.xPct * realtime.containerSize.width, top: cursor.yPct * realtime.containerSize.height }}
                >
                  <span className="inline-block size-2 rounded-full bg-foreground" aria-hidden />
                  <span className="ml-1 rounded-full bg-foreground/85 px-1.5 py-0.5 text-[10px] text-background">
                    {member?.name ?? id}
                  </span>
                </span>
              )
            })
          : null}

        <DndContext sensors={sensors} onDragEnd={handleDragEnd}>
          <div className="grid gap-4 lg:grid-cols-5">
            {/* Candidatos */}
            <AppleCard className="lg:col-span-3">
              <AppleCardHeader>
                <div>
                  <AppleCardTitle>Candidatos</AppleCardTitle>
                  <AppleCardDescription>
                    {props.hasPoll
                      ? "Reacciones de la encuesta del miércoles — verde = trabajó el finde pasado (sugerencia, no regla)."
                      : "Modo manual — agregá candidatos abajo; verde = trabajó el finde pasado (sugerencia)."}
                  </AppleCardDescription>
                </div>
              </AppleCardHeader>
              {candidates.length === 0 ? (
                <p className="py-6 text-center text-sm text-muted-foreground">
                  {props.hasPoll
                    ? "Nadie reaccionó todavía en esta célula."
                    : "Sin candidatos — agregalos a mano en la card de abajo."}
                </p>
              ) : (
                <div className="overflow-x-auto pb-1">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left text-xs text-muted-foreground">
                        <th className="py-2 pr-3 font-medium">Candidato</th>
                        <th className="py-2 pr-3 text-center font-medium">Sábado</th>
                        <th className="py-2 pr-3 text-center font-medium">Domingo</th>
                        <th className="py-2 text-right font-medium">Estado</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-foreground/5">
                      {candidates.map((candidate) => (
                        <tr key={candidate.slackUserId}>
                          <td className="py-2 pr-3">
                            <div className="flex items-center gap-2">
                              <CandidateChip
                                personId={candidate.personId}
                                name={candidate.displayName}
                                workedLastWeekend={candidate.workedLastWeekend}
                              />
                              {candidate.conflict ? (
                                <Badge variant="outline" className="font-normal text-muted-foreground">
                                  conflictivo
                                </Badge>
                              ) : null}
                            </div>
                          </td>
                          <td className="py-2 pr-3 text-center tabular-nums">
                            {candidate.choice === "both" || candidate.choice === "saturday" ? "✓" : "—"}
                          </td>
                          <td className="py-2 pr-3 text-center tabular-nums">
                            {candidate.choice === "both" || candidate.choice === "sunday" ? "✓" : "—"}
                          </td>
                          <td className="py-2 text-right">
                            <span className="text-xs text-muted-foreground">
                              {CHOICE_LABEL[candidate.choice]}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </AppleCard>

            {/* Armado del finde */}
            <div className="flex flex-col gap-4 lg:col-span-2">
              <AppleCard className="flex-1">
                <AppleCardHeader>
                  <div>
                    <AppleCardTitle>Armado del finde</AppleCardTitle>
                    <AppleCardDescription>
                      Arrastrá candidatos a cada día. Verde = trabajó el finde pasado.
                    </AppleCardDescription>
                  </div>
                </AppleCardHeader>
                <div className="flex flex-col gap-3 sm:flex-row">
                  <DayColumn
                    date={saturdayDate}
                    label="Sábado"
                    assigned={sabKeys}
                    quota={quotaSab}
                    candidatesById={candidatesById}
                    onQuotaChange={(slots) => handleQuotaChange(saturdayDate, slots)}
                    onRemove={(key) => {
                      setSabKeys((current) => current.filter((id) => id !== key))
                      setDirty(true)
                    }}
                  />
                  <DayColumn
                    date={sundayDate}
                    label="Domingo"
                    assigned={domKeys}
                    quota={quotaDom}
                    candidatesById={candidatesById}
                    onQuotaChange={(slots) => handleQuotaChange(sundayDate, slots)}
                    onRemove={(key) => {
                      setDomKeys((current) => current.filter((id) => id !== key))
                      setDirty(true)
                    }}
                  />
                </div>
              </AppleCard>

              {/* Candidato manual — guaridas sin Slack. */}
              <AppleCard>
                <AppleCardHeader>
                  <div>
                    <AppleCardTitle>Agregar candidato</AppleCardTitle>
                    <AppleCardDescription>
                      Carga manual — para probar sin encuesta o sumar alguien que no reaccionó.
                    </AppleCardDescription>
                  </div>
                </AppleCardHeader>
                <div className="flex flex-wrap items-end gap-2">
                  <div className="min-w-40 flex-1 space-y-1.5">
                    <Label className="text-xs text-muted-foreground">Persona</Label>
                    {props.linkTargets.length === 0 ? (
                      <p className="text-xs text-muted-foreground">Sin miembros para vincular.</p>
                    ) : (
                      <div className="relative">
                        <button
                          type="button"
                          aria-haspopup="listbox"
                          aria-expanded={manualOpen}
                          aria-label="Elegí una persona para agregar como candidato"
                          onClick={() => setManualOpen((value) => !value)}
                          disabled={pending}
                          className="flex h-8 w-full items-center justify-between gap-2 rounded-md border border-input bg-transparent px-3 text-sm shadow-xs transition-colors outline-none hover:bg-muted/40 focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          <span className="truncate text-muted-foreground">
                            {selectedManualTarget ? (
                              <span className="text-foreground">{selectedManualTarget.displayName}</span>
                            ) : (
                              "Elegí una persona…"
                            )}
                          </span>
                          <ChevronDownIcon className="size-4 shrink-0 opacity-60" aria-hidden />
                        </button>
                        {manualOpen ? (
                          <>
                            <button
                              type="button"
                              aria-hidden
                              tabIndex={-1}
                              onClick={() => setManualOpen(false)}
                              className="fixed inset-0 z-10 cursor-default"
                            />
                            <div
                              role="listbox"
                              aria-label="Personas para agregar"
                              className="absolute z-20 mt-1 max-h-56 w-full overflow-auto rounded-xl border border-foreground/10 bg-popover p-1 shadow-lg"
                            >
                              <Input
                                autoFocus
                                type="search"
                                value={manualQuery}
                                onChange={(event) => setManualQuery(event.target.value)}
                                onKeyDown={(event) => {
                                  if (event.key === "Escape") setManualOpen(false)
                                }}
                                placeholder="Buscar persona…"
                                aria-label="Buscar persona"
                                className="h-8"
                              />
                              {visibleManualTargets.length === 0 ? (
                                <p className="px-2 py-2 text-xs text-muted-foreground">Sin resultados</p>
                              ) : (
                                visibleManualTargets.map((target) => (
                                  <button
                                    key={target.personId}
                                    type="button"
                                    role="option"
                                    aria-selected={target.personId === manualPersonId}
                                    onMouseDown={(event) => event.preventDefault()}
                                    onClick={() => {
                                      setManualPersonId(target.personId)
                                      setManualOpen(false)
                                    }}
                                    className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-muted"
                                  >
                                    <span className="truncate">{target.displayName}</span>
                                    {target.celula ? (
                                      <span className="shrink-0 text-[11px] text-muted-foreground">{target.celula}</span>
                                    ) : null}
                                  </button>
                                ))
                              )}
                            </div>
                          </>
                        ) : null}
                      </div>
                    )}
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="guaridas-manual-choice" className="text-xs text-muted-foreground">
                      Aplica a
                    </Label>
                    <NativeSelect
                      id="guaridas-manual-choice"
                      value={manualChoice}
                      onChange={(event) => setManualChoice(event.target.value)}
                      className="w-36"
                      disabled={pending}
                    >
                      {MANUAL_CHOICES.map((option) => (
                        <NativeSelectOption key={option.value} value={option.value}>
                          {option.label}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                  <Button type="button" size="sm" onClick={handleAddManual} disabled={pending || !manualPersonId}>
                    <UserPlusIcon className="size-3.5" aria-hidden />
                    Agregar
                  </Button>
                </div>
                {props.manualPersonIds.length > 0 ? (
                  <ul className="mt-3 divide-y divide-foreground/5">
                    {props.manualPersonIds.map((personId) => (
                      <li key={personId} className="flex items-center justify-between gap-2 py-1.5">
                        <span className="truncate text-sm text-foreground">
                          {candidatesById.get(`p:${personId}`)?.displayName ?? personId}
                        </span>
                        <button
                          type="button"
                          onClick={() => handleRemoveManual(personId)}
                          disabled={pending}
                          aria-label="Quitar candidato manual"
                          className="rounded-full px-2 text-xs text-muted-foreground hover:text-destructive"
                        >
                          Quitar
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </AppleCard>

              {/* Sin vincular (mismo patrón que /seguimiento). */}
              {unlinked.length > 0 ? (
                <AppleCard>
                  <AppleCardHeader>
                    <div>
                      <AppleCardTitle>Sin vincular: {unlinked.length}</AppleCardTitle>
                      <AppleCardDescription>
                        Reaccionaron pero no matchean a nadie — vinculálos para que sumen al armado.
                      </AppleCardDescription>
                    </div>
                  </AppleCardHeader>
                  <ul className="divide-y divide-foreground/5">
                    {unlinked.map((candidate) => (
                      <li key={candidate.slackUserId} className="flex items-center gap-2 py-2">
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-medium text-foreground">
                            {candidate.displayName}
                          </p>
                          <p className="truncate font-mono text-xs text-muted-foreground">
                            {candidate.slackUserId}
                          </p>
                        </div>
                        <NativeSelect
                          value={linkChoice[candidate.slackUserId] ?? ""}
                          onChange={(event) =>
                            setLinkChoice((current) => ({
                              ...current,
                              [candidate.slackUserId]: event.target.value,
                            }))
                          }
                          aria-label={`Vincular ${candidate.displayName} a`}
                          className="min-w-32 flex-1"
                        >
                          <NativeSelectOption value="">Vincular a…</NativeSelectOption>
                          {props.linkTargets.map((target) => (
                            <NativeSelectOption key={target.personId} value={target.personId}>
                              {target.displayName}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={pending}
                          onClick={() => handleLink(candidate.slackUserId)}
                        >
                          Vincular
                        </Button>
                      </li>
                    ))}
                  </ul>
                </AppleCard>
              ) : null}
            </div>
          </div>
        </DndContext>
      </div>

      {/* Canal de Slack de la célula (lo mantiene la PM). */}
      <AppleCard>
        <details className="group">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2">
            <div>
              <AppleCardTitle>Canal de Slack · {props.selectedCelula}</AppleCardTitle>
              <AppleCardDescription>
                De dónde se lee la encuesta de los miércoles. Necesita que el bot sea miembro del canal.
              </AppleCardDescription>
            </div>
          </summary>
          <form
            className="mt-3 flex flex-wrap items-end gap-3"
            onSubmit={(event) => {
              event.preventDefault()
              const form = new FormData(event.currentTarget)
              const channelId = String(form.get("channelId") ?? "").trim()
              if (!channelId) {
                toast.error("Pegá el ID del canal (empieza con C)")
                return
              }
              startTransition(async () => {
                const result = await setWeekendChannelAction(props.selectedCelula, channelId)
                if (result.ok) toast.success("Canal guardado")
                else toast.error(result.error ?? "No se pudo guardar")
                router.refresh()
              })
            }}
          >
            <div className="min-w-0 flex-1 space-y-1.5">
              <Label htmlFor="guaridas-channel" className="text-xs text-muted-foreground">
                ID del canal
              </Label>
              <Input
                id="guaridas-channel"
                name="channelId"
                defaultValue={props.celulas.find((cell) => cell.celula === props.selectedCelula)?.channelId ?? ""}
                placeholder="C0ABCDEF123"
                className="font-mono"
              />
            </div>
            <Button type="submit" size="sm" disabled={pending}>
              Guardar canal
            </Button>
          </form>
        </details>
      </AppleCard>
    </div>
  )
}
