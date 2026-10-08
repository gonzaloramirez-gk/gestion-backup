"use client"

import { useRef, useState, useTransition } from "react"
import { CheckIcon, ChevronsUpDownIcon, FileSpreadsheetIcon, Loader2Icon, PlusIcon, Trash2Icon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { analyzeTaskSheetAction, createTaskAction, updateTaskAction } from "@/lib/actions/tasks"
import { cn } from "@/lib/utils"
import type { Task, TaskSheetMember } from "@/lib/domain"
import type { SheetColumnMap } from "@/lib/services/task-sheets"

type MemberRow = {
  memberId: string
  sheetUser: string
}

/** Selector de miembro de planilla con búsqueda (todos los usuarios, sin PM). */
function MemberSelect({
  value,
  members,
  label,
  onChange,
}: {
  value: string
  members: Array<{ id: string; name: string }>
  label: string
  onChange: (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const selected = members.find((m) => m.id === value)
  const filtered = members.filter((m) => m.name.toLowerCase().includes(query.trim().toLowerCase()))

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button type="button" variant="outline" role="combobox" aria-label={`${label} miembro`} className="w-48 justify-start font-normal" onClick={() => setOpen((o) => !o)}>
            <span className="min-w-0 flex-1 truncate text-left">{selected?.name ?? "Seleccionar…"}</span>
            <ChevronsUpDownIcon className="size-4 shrink-0 opacity-50" aria-hidden />
          </Button>
        }
      />
      <PopoverContent align="start" side="bottom" sideOffset={6} className="w-72 p-0">
        <div className="border-b border-foreground/10 p-2">
          <Input
            autoFocus
            placeholder="Buscar usuario..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="h-8"
          />
        </div>
        <ScrollArea className="max-h-60">
          <ul className="p-1">
            {filtered.length === 0 ? (
              <li className="px-2 py-2 text-sm text-muted-foreground">Sin resultados</li>
            ) : (
              filtered.map((m) => (
                <li key={m.id}>
                  <button
                    type="button"
                    onClick={() => {
                      onChange(m.id)
                      setOpen(false)
                      setQuery("")
                    }}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm text-left transition-colors hover:bg-accent hover:text-accent-foreground"
                  >
                    <span className="min-w-0 flex-1 truncate">{m.name}</span>
                    {m.id === value ? <CheckIcon className="size-4 shrink-0 text-primary" aria-hidden /> : null}
                  </button>
                </li>
              ))
            )}
          </ul>
        </ScrollArea>
      </PopoverContent>
    </Popover>
  )
}

/** Column map state (same shape as the persisted SheetColumnMap). */
type ColumnMapState = SheetColumnMap

const EMPTY_COLUMN_MAP: ColumnMapState = {
  user: null,
  date: null,
  status: null,
  results: [],
  combineResults: false,
  timestampStart: null,
  timestampEnd: null,
  detail: null,
  offeringAtt: null,
  rivalAtt: null,
}

/** JSON de tasks.sheet_column_map → estado del form (prefill al editar). */
function parseStoredColumnMap(json: string | null | undefined): ColumnMapState | null {
  if (!json) return null
  try {
    const parsed = JSON.parse(json) as Partial<ColumnMapState>
    if (!parsed || typeof parsed !== "object") return null
    return {
      user: typeof parsed.user === "string" ? parsed.user : null,
      date: typeof parsed.date === "string" ? parsed.date : null,
      status: typeof parsed.status === "string" ? parsed.status : null,
      results: Array.isArray(parsed.results) ? parsed.results.filter((r): r is string => typeof r === "string") : [],
      combineResults: parsed.combineResults === true,
      timestampStart: typeof parsed.timestampStart === "string" ? parsed.timestampStart : null,
      timestampEnd: typeof parsed.timestampEnd === "string" ? parsed.timestampEnd : null,
      detail: typeof parsed.detail === "string" ? parsed.detail : null,
      offeringAtt: typeof parsed.offeringAtt === "string" ? parsed.offeringAtt : null,
      rivalAtt: typeof parsed.rivalAtt === "string" ? parsed.rivalAtt : null,
    }
  } catch {
    return null
  }
}

/** Roles de columna de la hoja (excluye Resultado, que es multi-select, y el toggle COMBINAR). */
type SingleRoleKey = Exclude<keyof ColumnMapState, "results" | "combineResults">
const ROLE_ROWS: Array<{ key: SingleRoleKey; label: string; required?: boolean }> = [
  { key: "user", label: "Usuario", required: true },
  { key: "date", label: "Fecha", required: true },
  { key: "status", label: "Estado" },
  { key: "timestampStart", label: "Time start" },
  { key: "timestampEnd", label: "Time end" },
  { key: "detail", label: "Detalle" },
  { key: "offeringAtt", label: "Offer att" },
  { key: "rivalAtt", label: "Rival att" },
]

/** Select de una columna de la hoja para un rol del mapa ("— no usar —" = null). */
function RoleSelect({
  label,
  required,
  value,
  headers,
  onChange,
}: {
  label: string
  required?: boolean
  value: string | null
  headers: string[]
  onChange: (value: string | null) => void
}) {
  // El valor guardado puede no estar entre los headers (mapa preexistente
  // sin re-analizar): se agrega como opción para que el Select lo muestre.
  const options = [...new Set([...(value ? [value] : []), ...headers])]
  return (
    <div className="grid grid-cols-[140px_1fr] items-center gap-2">
      <Label className="text-sm font-medium">
        {label}
        {required ? <span className="text-destructive"> *</span> : null}
      </Label>
      <Select
        value={value ?? ""}
        onValueChange={(next) => onChange(next === "" ? null : next)}
        items={options.map((option) => ({ value: option, label: option }))}
      >
        <SelectTrigger className="w-full" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="">— no usar —</SelectItem>
          {options.map((option) => (
            <SelectItem key={option} value={option}>
              {option}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}

type TaskFormProps = {
  /** Select options: own members ∪ already-linked on the task. */
  members: Array<{ id: string; name: string }>
  /** When provided the form edits this task, otherwise it creates one. */
  task?: Task
  /** Member ↔ sheet-user mapping currently stored on the task (edit mode). */
  taskSheetMembers?: TaskSheetMember[]
  /** Called after a successful submit (used to close inline editors). */
  onClose?: () => void
}

/**
 * Create/edit task. When a Google Sheets URL is pasted, the task becomes a
 * "planilla": the server imports the sheet automatically and the form maps
 * each member to their username in the sheet (e.g. Eduardo Cardoso →
 * ext_cardedua) — the mapping is typed by hand, the counting is automatic.
 */
export function TaskForm({ members, task, taskSheetMembers, onClose }: TaskFormProps) {
  const [isPending, startTransition] = useTransition()
  const [title, setTitle] = useState(task?.title ?? "")
  const [sheetUrl, setSheetUrl] = useState(task?.sheetUrl ?? "")
  const [gapThreshold, setGapThreshold] = useState(() =>
    task ? String(Math.round((task.gapThresholdSeconds ?? 120) / 60)) : "2",
  )
  // Máximo tolerable por tarea (segundos) — OBLIGATORIO (O1). En edición se
  // precarga el valor guardado; en alta arranca vacío (sin default silencioso).
  const [maxTolerance, setMaxTolerance] = useState(() =>
    task ? String(task.maxGapToleranceSeconds) : "",
  )
  const [rows, setRows] = useState<MemberRow[]>(() => {
    if (taskSheetMembers && taskSheetMembers.length > 0) {
      return taskSheetMembers.map((link) => ({ memberId: link.memberId, sheetUser: link.sheetUser }))
    }
    return [{ memberId: members[0]?.id ?? "", sheetUser: "" }]
  })
  // Mapa de columnas de la hoja: se llena con "Analizar" (sugerencia) o con
  // el mapa ya guardado de la tarea (edición — sin re-analizar).
  const [headers, setHeaders] = useState<string[] | null>(null)
  const [columnMap, setColumnMap] = useState<ColumnMapState | null>(() =>
    task ? parseStoredColumnMap(task.sheetColumnMap) : null,
  )
  const [analyzing, setAnalyzing] = useState(false)
  const formRef = useRef<HTMLFormElement>(null)
  const formKey = task?.id ?? "create"
  const titleId = `task-title-${formKey}`
  const descriptionId = `task-description-${formKey}`
  const toleranceId = `task-tolerance-${formKey}`

  function updateRow(index: number, patch: Partial<MemberRow>) {
    setRows((current) => current.map((row, i) => (i === index ? { ...row, ...patch } : row)))
  }

  function updateRole(key: SingleRoleKey, value: string | null) {
    setColumnMap((current) => ({ ...(current ?? EMPTY_COLUMN_MAP), [key]: value }))
  }

  function toggleResultHeader(header: string) {
    setColumnMap((current) => {
      const base = current ?? EMPTY_COLUMN_MAP
      if (base.results.includes(header)) {
        const results = base.results.filter((r) => r !== header)
        // El modo COMBINAR requiere ≥2 columnas: al quedar menos, se apaga.
        return { ...base, results, combineResults: results.length >= 2 ? base.combineResults : false }
      }
      // Máximo 3 columnas de resultado (multi-site).
      if (base.results.length >= 3) return base
      return { ...base, results: [...base.results, header] }
    })
  }

  function toggleCombineResults(enabled: boolean) {
    setColumnMap((current) => ({ ...(current ?? EMPTY_COLUMN_MAP), combineResults: enabled }))
  }

  async function analyze() {
    const url = sheetUrl.trim()
    if (!url) {
      toast.error("Pegá la URL de la planilla primero.")
      return
    }
    setAnalyzing(true)
    try {
      const result = await analyzeTaskSheetAction(url)
      if (!result.ok) {
        toast.error(result.error)
        return
      }
      setHeaders(result.data.headers)
      setColumnMap(result.data.suggestion)
    } finally {
      setAnalyzing(false)
    }
  }

  function submit(formData: FormData) {
    const title = String(formData.get("title") ?? "")
    const description = String(formData.get("description") ?? "") || undefined
    const url = sheetUrl.trim() || null
    const gapMinutes = Number(gapThreshold)
    const gapThresholdSeconds = Number.isFinite(gapMinutes) && gapMinutes > 0 ? gapMinutes * 60 : 120
    const maxGapToleranceSeconds = Number(maxTolerance)
    const sheetMembers = rows.filter((row) => row.memberId && row.sheetUser.trim())
    // Mapa de columnas: se envía solo cuando hay hoja y hay algún rol mapeado
    // (sin mapeo → null: legacy / limpiar el mapa guardado).
    const sheetColumnMap =
      url && columnMap && (columnMap.user || columnMap.date || columnMap.results.length > 0) ? columnMap : null

    startTransition(async () => {
      const result = task
        ? await updateTaskAction(task.id, {
            title,
            description: description ?? null,
            sheetUrl: url,
            sheetMembers,
            gapThresholdSeconds,
            maxGapToleranceSeconds,
            sheetColumnMap,
          })
        : await createTaskAction({ title, description, sheetUrl: url, sheetMembers, gapThresholdSeconds, maxGapToleranceSeconds, sheetColumnMap })
      if (!result.ok) {
        toast.error(result.error)
        return
      }
      const { sync } = result.data
      if (sync) {
        if (sync.warning) {
          toast.warning(
            `Tarea ${task ? "actualizada" : "creada"}, pero ${sync.warning.charAt(0).toLowerCase()}${sync.warning.slice(1)}`,
          )
        } else {
          toast.success(
            `Planilla importada: ${sync.countedRows} tareas done de ${sync.totalRows} filas.`,
          )
        }
        const unmatched = Object.keys(sync.unmatchedUsers)
        if (unmatched.length > 0) {
          toast.warning(
            `${unmatched.length} usuario(s) sin mapear: ${unmatched.slice(0, 5).join(", ")}${unmatched.length > 5 ? "…" : ""}`,
          )
        }
      } else {
        toast.success(task ? "Tarea actualizada" : "Tarea creada")
      }
      if (!task) {
        formRef.current?.reset()
        setSheetUrl("")
        setRows([{ memberId: members[0]?.id ?? "", sheetUser: "" }])
        setMaxTolerance("")
      }
      onClose?.()
    })
  }

  const hasSheet = Boolean(sheetUrl.trim())
  // La sección de miembros (y el umbral de bache) queda visible aunque la URL
  // esté vacía: para una planilla push-only (sin hoja vinculable) el mapeo
  // usuario↔miembro ES de la tarea, no de la hoja. Sin esto, borrar la URL
  // escondía la lista de usuarios.
  const showPlanillaFields = hasSheet || (taskSheetMembers?.length ?? 0) > 0
  const toleranceSeconds = Number(maxTolerance)
  const validTolerance = Number.isInteger(toleranceSeconds) && toleranceSeconds >= 1
  const valid =
    Boolean(title.trim()) &&
    validTolerance &&
    (!hasSheet || rows.some((row) => row.memberId && row.sheetUser.trim()))

  return (
    <form
      ref={formRef}
      action={submit}
      className="grid gap-4 rounded-2xl bg-muted/40 p-4"
    >
      <div className="space-y-1.5">
        <Label htmlFor={titleId}>Título</Label>
        <Input
          id={titleId}
          name="title"
          required
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder="Qué hay que hacer…"
        />
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={descriptionId}>Descripción</Label>
        <Textarea
          id={descriptionId}
          name="description"
          defaultValue={task?.description ?? ""}
          placeholder="Contexto opcional…"
          rows={2}
        />
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={toleranceId}>
          Máximo tolerable de inactividad (segundos)<span className="text-destructive"> *</span>
        </Label>
        <Input
          id={toleranceId}
          type="number"
          min={1}
          step={1}
          required
          value={maxTolerance}
          onChange={(event) => setMaxTolerance(event.target.value)}
          placeholder="ej: 120"
          className="w-32"
        />
        <p className="text-xs text-muted-foreground">
          Inactividad que se considera normal en esta tarea. Lo que la supere —y no llegue a 10 min— se
          acumula como exceso por período. Obligatorio.
        </p>
      </div>

      <div className="space-y-2 border-t border-foreground/5 pt-3">
        <div className="flex items-center gap-2">
          <FileSpreadsheetIcon className="size-4 text-muted-foreground" aria-hidden />
          <Label htmlFor={`task-sheet-${formKey}`} className="text-sm font-semibold">
            Planilla de Google Sheets (opcional)
          </Label>
        </div>
        <p className="text-xs text-muted-foreground">
          Pegá la URL pública de la hoja y el sistema importa los conteos automáticamente
          (filas con estado <span className="font-medium text-foreground">done</span>, con
          desglose por resultado).
        </p>
        <div className="flex items-center gap-2">
          <Input
            id={`task-sheet-${formKey}`}
            value={sheetUrl}
            onChange={(event) => {
              setSheetUrl(event.target.value)
              // La URL cambió: el análisis previo ya no corresponde (el mapa
              // guardado de la tarea se conserva hasta re-analizar/guardar).
              setHeaders(null)
            }}
            placeholder="https://docs.google.com/spreadsheets/d/…"
            inputMode="url"
            className="flex-1"
          />
          <Button
            type="button"
            variant="outline"
            onClick={analyze}
            disabled={analyzing || !sheetUrl.trim()}
            aria-label="Analizar planilla"
          >
            {analyzing ? (
              <Loader2Icon className="size-4 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden />
            ) : (
              <FileSpreadsheetIcon className="size-4" aria-hidden />
            )}
            Analizar
          </Button>
        </div>
      </div>

      {hasSheet && (headers !== null || columnMap !== null) ? (
        <div className="space-y-2 border-t border-foreground/5 pt-3">
          <Label className="text-sm font-semibold">Columnas de la planilla</Label>
          <p className="text-xs text-muted-foreground">
            Mapeá qué columna cumple cada rol. Requeridas para el seguimiento: Usuario, Fecha y al menos un
            Resultado. Estado y timestamps mejoran el seguimiento (modo clásico y brechas).
          </p>
          <div className="space-y-2">
            {ROLE_ROWS.slice(0, 2).map((role) => (
              <RoleSelect
                key={role.key}
                label={role.label}
                required={role.required}
                value={columnMap?.[role.key] ?? null}
                headers={headers ?? []}
                onChange={(value) => updateRole(role.key, value)}
              />
            ))}

            {/* Resultado: multi-select por chips (hasta 3 columnas). */}
            <div className="grid grid-cols-[140px_1fr] items-start gap-2">
              <Label className="pt-1 text-sm font-medium">
                Resultado<span className="text-destructive"> *</span>
              </Label>
              <div className="flex flex-wrap gap-1.5">
                {(headers ?? []).map((header) => {
                  const selected = columnMap?.results.includes(header) ?? false
                  const disabled = !selected && (columnMap?.results.length ?? 0) >= 3
                  return (
                    <button
                      key={header}
                      type="button"
                      disabled={disabled}
                      onClick={() => toggleResultHeader(header)}
                      className={cn(
                        "rounded-full border px-3 py-1 text-xs font-medium transition-colors",
                        selected
                          ? "border-transparent bg-foreground text-background"
                          : "bg-foreground/5 text-muted-foreground hover:bg-foreground/10 hover:text-foreground",
                        disabled && "cursor-not-allowed opacity-40",
                      )}
                    >
                      {header}
                    </button>
                  )
                })}
                {(headers ?? []).length === 0 ? (
                  <span className="text-xs text-muted-foreground">La planilla no devolvió columnas.</span>
                ) : null}
              </div>
            </div>

            {/* Modo COMBINAR: solo tiene sentido con ≥2 columnas de resultado.
                Cada fila cuenta 1 vez con el valor compuesto (join "+" crudo). */}
            {(columnMap?.results.length ?? 0) >= 2 ? (
              <div className="grid grid-cols-[140px_1fr] items-start gap-2">
                <div />
                <label className="flex items-start gap-2 text-sm">
                  <Checkbox
                    checked={columnMap?.combineResults ?? false}
                    onCheckedChange={(checked) => toggleCombineResults(checked === true)}
                    aria-label="Combinar resultados"
                    className="mt-0.5"
                  />
                  <span className="text-muted-foreground">
                    Combinar resultados (cada fila cuenta 1 vez con el valor compuesto, ej.{" "}
                    <span className="font-medium text-foreground">match+not_found</span>)
                  </span>
                </label>
              </div>
            ) : null}

            {ROLE_ROWS.slice(2).map((role) => (
              <RoleSelect
                key={role.key}
                label={role.label}
                required={role.required}
                value={columnMap?.[role.key] ?? null}
                headers={headers ?? []}
                onChange={(value) => updateRole(role.key, value)}
              />
            ))}
          </div>
        </div>
      ) : null}

      {showPlanillaFields ? (
        <div className="space-y-1.5">
          <Label htmlFor={`task-gap-${formKey}`}>Umbral de bache (minutos)</Label>
          <Input
            id={`task-gap-${formKey}`}
            type="number"
            min={10}
            value={gapThreshold}
            onChange={(event) => setGapThreshold(event.target.value)}
            className="w-32"
          />
          <p className="text-xs text-muted-foreground">
            Mínimo global: 10 min (menos es ritmo normal de trabajo). Este umbral solo aplica si es mayor a 10.
          </p>
        </div>
      ) : null}

      {showPlanillaFields ? (
        <div className="space-y-2 border-t border-foreground/5 pt-3">
          <Label className="text-sm font-semibold">Miembros que trabajan en la planilla</Label>
          <div className="space-y-2">
            {rows.map((row, index) => (
              <div key={index} className="flex items-center gap-2">
                <MemberSelect
                  value={row.memberId}
                  members={members}
                  label={`Miembro ${index + 1}`}
                  onChange={(memberId) => updateRow(index, { memberId })}
                />
                <Input
                  value={row.sheetUser}
                  onChange={(event) => updateRow(index, { sheetUser: event.target.value })}
                  placeholder="Usuario en la planilla (ej: ext_cardedua)"
                  className="flex-1"
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Quitar miembro"
                  disabled={rows.length === 1}
                  onClick={() => setRows((current) => current.filter((_, i) => i !== index))}
                >
                  <Trash2Icon className="size-4" />
                </Button>
              </div>
            ))}
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setRows((current) => [...current, { memberId: members[0]?.id ?? "", sheetUser: "" }])}
          >
            <PlusIcon className="size-4" aria-hidden />
            Agregar miembro
          </Button>
        </div>
      ) : null}

      <div className="flex items-center gap-2">
        <Button type="submit" disabled={isPending || !valid}>
          {isPending ? (
            <Loader2Icon className="size-4 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden />
          ) : task ? (
            "Guardar cambios"
          ) : (
            "Crear tarea"
          )}
        </Button>
        {onClose ? (
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
        ) : null}
      </div>
    </form>
  )
}
