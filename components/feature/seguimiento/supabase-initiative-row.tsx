"use client"

/**
 * Fila gemela de TaskItem para iniciativas Supabase en /seguimiento:
 * mismo <li> (rounded-2xl bg-muted/40 px-4 py-3), mismo título y meta de
 * estado (tareas del período · última entrega) en lugar de la meta de planilla.
 * Los chips de fuente son opcionales (la vista unificada muestra UN solo
 * badge junto a la config seleccionada, no por fila).
 *
 * El nombre linkea al drill del reporte (?schema=) — mismo GET server-first
 * que las pills. Eliminar y registrar son la superficie de test de
 * app/seguimiento/actions (mismas actions, sin duplicar lógica).
 */
import Link from "next/link"
import { useRouter } from "next/navigation"
import { useState, useTransition } from "react"
import { ArchiveIcon, ArchiveRestoreIcon, PencilIcon, Trash2Icon } from "lucide-react"
import { toast } from "sonner"

import { TaskSourceChips, type TaskSource } from "@/components/feature/task-item"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { normalizeInitiativeName } from "@/lib/domain/initiative-name"
import { formatArgTime } from "./format"

export type SupabaseInitiativeRowProps = {
  schemaId: string
  name: string
  /** Drill al reporte ya filtrado por esta iniciativa (fecha/célula preservadas). */
  href: string
  /** Tareas únicas del día (misma dedupe que el reporte). */
  tareasHoy: number
  /** Etiqueta del período ("hoy" por defecto; el padre pasa "en el rango" si desde≠hasta). */
  periodoLabel?: string
  ultimaIso: string | null
  /** team_owner · bu · track (null si el catálogo no los trae). */
  context: string | null
  /**
   * Fuente(s) — opcional: la vista unificada ya muestra UN solo badge junto
   * a la config seleccionada, así que el panel lo omite (sin chips).
   */
  sources?: TaskSource[]
  /**
   * Variante `bare` para las pills de /seguimiento: MISMA lógica (link +
   * delete con su action), pero raíz <div> en vez de <li> (la pill ya es
   * el <li>).
   */
  bare?: boolean
  /** PM read-only: oculta el botón Eliminar (solo supervisor). */
  readOnly?: boolean
  /**
   * Máximo tolerable de la iniciativa en segundos (085): base del modelo de
   * exceso de plataforma. Null/ausente = legacy pre-085 (se lee como 120).
   */
  maxGapToleranceSeconds?: number | null
  /**
   * ISO de archivado (085): no-null = archivada (el sync la saltea, el
   * historial queda). La fila muestra "Archivada" + Desarchivar en vez de
   * Editar/Archivar.
   */
  archivedAt?: string | null
}

export function SupabaseInitiativeRow({
  schemaId,
  name,
  href,
  tareasHoy,
  periodoLabel = "hoy",
  ultimaIso,
  context,
  sources,
  bare = false,
  readOnly = false,
  maxGapToleranceSeconds = null,
  archivedAt = null,
}: SupabaseInitiativeRowProps) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [editing, setEditing] = useState(false)
  const [displayName, setDisplayName] = useState(name)
  const [tolerance, setTolerance] = useState(() =>
    typeof maxGapToleranceSeconds === "number" ? String(maxGapToleranceSeconds) : "",
  )
  const Root = bare ? "div" : "li"
  const archived = archivedAt !== null && archivedAt !== undefined

  function remove() {
    if (!confirm(`Eliminar "${name}" y todas sus entregas? (limpieza de test)`)) return
    startTransition(async () => {
      const { deleteInitiativeAction } = await import("@/app/seguimiento/actions")
      const result = await deleteInitiativeAction(schemaId)
      if (result.ok) toast.success(`"${name}" eliminada`)
      else toast.error(result.error)
      router.refresh()
    })
  }

  function archive() {
    if (!confirm(`Archivar "${name}"? Deja de sincronizarse pero conserva el historial.`)) return
    startTransition(async () => {
      const { archiveSupabaseInitiativeAction } = await import("@/app/seguimiento/actions")
      const result = await archiveSupabaseInitiativeAction(schemaId)
      if (result.ok) toast.success(`"${name}" archivada`)
      else toast.error(result.error)
      router.refresh()
    })
  }

  function unarchive() {
    startTransition(async () => {
      const { unarchiveSupabaseInitiativeAction } = await import("@/app/seguimiento/actions")
      const result = await unarchiveSupabaseInitiativeAction(schemaId)
      if (result.ok) toast.success(`"${name}" desarchivada`)
      else toast.error(result.error)
      router.refresh()
    })
  }

  function saveEdits() {
    const parsed = normalizeInitiativeName(displayName)
    if (!parsed.ok) {
      toast.error(parsed.error)
      return
    }
    const value = Number(tolerance)
    if (!Number.isInteger(value) || value < 1) {
      toast.error("El máximo tolerable debe ser un entero positivo en segundos (mínimo 1).")
      return
    }
    startTransition(async () => {
      const { renameSupabaseInitiativeAction, updateSupabaseInitiativeAction } = await import(
        "@/app/seguimiento/actions"
      )
      if (parsed.name !== name) {
        const renamed = await renameSupabaseInitiativeAction(schemaId, parsed.name)
        if (!renamed.ok) {
          toast.error(renamed.error)
          return
        }
      }
      const result = await updateSupabaseInitiativeAction(schemaId, value)
      if (result.ok) {
        toast.success(
          parsed.name !== name
            ? `Renombrada a "${parsed.name}" (tolerancia ${result.data.maxGapToleranceSeconds}s)`
            : `"${parsed.name}": tolerancia ${result.data.maxGapToleranceSeconds}s`,
        )
        setEditing(false)
      } else {
        toast.error(result.error)
      }
      router.refresh()
    })
  }

  return (
    <Root className="rounded-2xl bg-muted/40 px-4 py-3">
      <div className="flex items-start justify-between gap-3">
      <Link
        href={href}
        aria-label={`Ver reporte de ${name}`}
        className="group flex min-w-0 flex-1 flex-col gap-1 text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <p className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-sm font-medium text-foreground transition-colors group-hover:text-primary">
            {name}
          </span>
          {sources && sources.length > 0 ? <TaskSourceChips sources={sources} /> : null}
          {archived ? (
            <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
              Archivada
            </span>
          ) : null}
        </p>
        <p className="text-xs text-muted-foreground">
          {tareasHoy === 0
            ? `Sin entregas ${periodoLabel}`
            : `${tareasHoy} tarea${tareasHoy === 1 ? "" : "s"} ${periodoLabel}${ultimaIso ? ` · última ${formatArgTime(ultimaIso)}` : ""}`}
          {typeof maxGapToleranceSeconds === "number" ? ` · tolerancia ${maxGapToleranceSeconds}s` : null}
        </p>
        {context ? <p className="truncate text-xs text-muted-foreground">{context}</p> : null}
      </Link>

      {!readOnly ? (
        <div className="flex shrink-0 items-center gap-1">
          {archived ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={`Desarchivar ${name}`}
              title="Desarchivar iniciativa (vuelve al sync normal)"
              onClick={unarchive}
              disabled={isPending}
            >
              <ArchiveRestoreIcon className="size-4" aria-hidden />
            </Button>
          ) : (
            <>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`Editar ${name}`}
                title="Editar nombre y máximo tolerable"
                onClick={() => {
                  setDisplayName(name)
                  setTolerance(
                    typeof maxGapToleranceSeconds === "number" ? String(maxGapToleranceSeconds) : "",
                  )
                  setEditing((value) => !value)
                }}
                disabled={isPending}
              >
                <PencilIcon className="size-4" aria-hidden />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`Archivar ${name}`}
                title="Archivar iniciativa (deja de sincronizarse, conserva el historial)"
                onClick={archive}
                disabled={isPending}
              >
                <ArchiveIcon className="size-4" aria-hidden />
              </Button>
            </>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`Eliminar ${name}`}
            title="Eliminar iniciativa (limpieza de test)"
            className="text-destructive hover:text-destructive"
            onClick={remove}
            disabled={isPending}
          >
            <Trash2Icon className="size-4" aria-hidden />
          </Button>
        </div>
      ) : null}
      </div>
      {!readOnly && editing && !archived ? (
        <form
          className="mt-2 flex flex-wrap items-end gap-2 border-t border-foreground/5 pt-2"
          onSubmit={(event) => {
            event.preventDefault()
            saveEdits()
          }}
        >
          <div className="min-w-0 flex-1 space-y-1">
            <Label htmlFor={`nombre-${schemaId}`} className="text-xs text-muted-foreground">
              Nombre visible
            </Label>
            <Input
              id={`nombre-${schemaId}`}
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              placeholder="Ej. Search 1P 3IF"
              maxLength={80}
              className="h-8"
              spellCheck={false}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`tolerancia-${schemaId}`} className="text-xs text-muted-foreground">
              Máximo tolerable (segundos)
            </Label>
            <Input
              id={`tolerancia-${schemaId}`}
              value={tolerance}
              onChange={(event) => setTolerance(event.target.value)}
              placeholder="120"
              inputMode="numeric"
              className="h-8 w-28"
              spellCheck={false}
            />
          </div>
          <Button type="submit" size="sm" disabled={isPending}>
            {isPending ? "Guardando…" : "Guardar"}
          </Button>
          <Button type="button" variant="ghost" size="sm" disabled={isPending} onClick={() => setEditing(false)}>
            Cancelar
          </Button>
        </form>
      ) : null}
    </Root>
  )
}

/**
 * Registro local por schema_id (misma registerInitiativeAction de test que
 * vivía en InitiativesCard): colapsado al pie de la lista única, sin segundo
 * header "Iniciativas".
 */
export function RegisterInitiativeForm() {
  const router = useRouter()
  const [schemaId, setSchemaId] = useState("")
  const [pending, startTransition] = useTransition()

  function handleRegister() {
    const value = schemaId.trim()
    if (!value) {
      toast.error("Pegá el schema_id de la iniciativa")
      return
    }
    startTransition(async () => {
      const { registerInitiativeAction } = await import("@/app/seguimiento/actions")
      const result = await registerInitiativeAction(value)
      if (result.ok) {
        toast.success(`"${result.data.name}": ${result.data.fetched} entregas (${result.data.upserted} nuevas)`)
        setSchemaId("")
      } else {
        toast.error(result.error)
      }
      router.refresh()
    })
  }

  return (
    <form
      className="flex flex-wrap items-end gap-2 pt-2"
      onSubmit={(event) => {
        event.preventDefault()
        handleRegister()
      }}
    >
      <div className="min-w-0 flex-1 space-y-1.5">
        <Label htmlFor="nueva-iniciativa-seguimiento" className="text-xs text-muted-foreground">
          Nueva iniciativa (schema_id)
        </Label>
        <Input
          id="nueva-iniciativa-seguimiento"
          value={schemaId}
          onChange={(event) => setSchemaId(event.target.value)}
          placeholder="5d92f441-f9fd-48ec-b681-22b04b98cbf9"
          className="font-mono"
          spellCheck={false}
        />
      </div>
      <Button type="submit" size="sm" disabled={pending}>
        {pending ? "Sincronizando…" : "Agregar y sincronizar"}
      </Button>
    </form>
  )
}
