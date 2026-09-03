"use client"

/**
 * Card compacta "Iniciativas" de /seguimiento (solo test local): lista las
 * iniciativas REGISTRADAS (catálogo, no solo las activas del día) con
 * eliminar (confirm simple) + formulario para pegar un schema_id y
 * "Agregar y sincronizar" (registerInitiativeAction). Al final de la vista,
 * después del bucket sin vincular — no toca KPIs/gráficos/tabla.
 */
import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { toast } from "sonner"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import type { InitiativeRow } from "@/lib/db/schema"
import { truncateLabel } from "./format"

function shortSchema(schemaId: string): string {
  return truncateLabel(schemaId, 9)
}

export function InitiativesCard({ registered }: { registered: InitiativeRow[] }) {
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
      // Import dinámico (igual que RefreshButton): las actions solo se
      // cargan al usar el form, no con la vista.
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

  function handleDelete(schema: string, name: string) {
    if (!confirm(`Eliminar "${name}" y todas sus entregas? (limpieza de test)`)) return
    startTransition(async () => {
      const { deleteInitiativeAction } = await import("@/app/seguimiento/actions")
      const result = await deleteInitiativeAction(schema)
      if (result.ok) toast.success(`"${name}" eliminada`)
      else toast.error(result.error)
      router.refresh()
    })
  }

  return (
    <AppleCard>
      <AppleCardHeader>
        <div>
          <AppleCardTitle>Iniciativas</AppleCardTitle>
          <AppleCardDescription>
            Registro local para el sync — pegá el schema_id (uuid) y se traen las entregas.
          </AppleCardDescription>
        </div>
      </AppleCardHeader>
      {registered.length > 0 ? (
        <ul className="divide-y divide-foreground/5">
          {registered.map((initiative) => (
            <li key={initiative.schema_id} className="flex items-center justify-between gap-3 py-2">
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-foreground">{initiative.name}</p>
                <p className="truncate font-mono text-xs text-muted-foreground" title={initiative.schema_id}>
                  {shortSchema(initiative.schema_id)}
                </p>
              </div>
              <Button
                variant="ghost"
                size="sm"
                disabled={pending}
                onClick={() => handleDelete(initiative.schema_id, initiative.name)}
              >
                Eliminar
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="py-2 text-sm text-muted-foreground">
          Todavía no hay iniciativas registradas — pegá el primer schema_id abajo.
        </p>
      )}
      <form
        className="flex flex-wrap items-end gap-2 pt-2"
        onSubmit={(event) => {
          event.preventDefault()
          handleRegister()
        }}
      >
        <div className="min-w-0 flex-1 space-y-1.5">
          <Label htmlFor="nueva-iniciativa" className="text-xs text-muted-foreground">
            Nueva iniciativa (schema_id)
          </Label>
          <Input
            id="nueva-iniciativa"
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
    </AppleCard>
  )
}
