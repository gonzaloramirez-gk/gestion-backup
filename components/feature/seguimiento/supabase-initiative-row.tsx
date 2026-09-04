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
import { Trash2Icon } from "lucide-react"
import { toast } from "sonner"

import { TaskSourceChips, type TaskSource } from "@/components/feature/task-item"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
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
}: SupabaseInitiativeRowProps) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const Root = bare ? "div" : "li"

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

  return (
    <Root className="flex items-start justify-between gap-3 rounded-2xl bg-muted/40 px-4 py-3">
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
        </p>
        <p className="text-xs text-muted-foreground">
          {tareasHoy === 0
            ? `Sin entregas ${periodoLabel}`
            : `${tareasHoy} tarea${tareasHoy === 1 ? "" : "s"} ${periodoLabel}${ultimaIso ? ` · última ${formatArgTime(ultimaIso)}` : ""}`}
        </p>
        {context ? <p className="truncate text-xs text-muted-foreground">{context}</p> : null}
      </Link>

      {!readOnly ? (
        <div className="flex shrink-0 items-center gap-1">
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
