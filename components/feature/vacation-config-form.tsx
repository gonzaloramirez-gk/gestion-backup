"use client"

/**
 * Config de vacaciones por usuario (VR-3): máximo de bloques (2..3). La
 * antigüedad se dejó de editar (no aporta a las reglas; el máximo se asigna
 * a mano) y se conserva tal cual estaba guardada.
 */
import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { Loader2Icon, SaveIcon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { updateVacationConfigAction } from "@/lib/actions/vacations"
import type { VacationUserConfig } from "@/lib/services/vacations"

export type VacationConfigFormProps = {
  memberId: string
  memberName: string
  config: VacationUserConfig
}

export function VacationConfigForm({ memberId, memberName, config }: VacationConfigFormProps) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [maxBlocks, setMaxBlocks] = useState(String(config.maxBlocks))

  function save() {
    const max = Math.min(3, Math.max(2, Math.trunc(Number(maxBlocks) || 2)))
    startTransition(async () => {
      const result = await updateVacationConfigAction(memberId, {
        // La antigüedad ya no se edita: se conserva el valor almacenado.
        seniorityYears: config.seniorityYears,
        maxBlocks: max,
      })
      if (result.ok) {
        toast.success("Configuración guardada.")
        router.refresh()
      } else {
        toast.error(result.error)
      }
    })
  }

  return (
    <div className="flex flex-wrap items-end gap-2">
      <label className="space-y-1">
        <span className="block text-xs font-medium text-muted-foreground">Máx. semanas</span>
        <select
          value={maxBlocks}
          onChange={(event) => setMaxBlocks(event.target.value)}
          className="h-8 w-28 rounded-lg border border-foreground/10 bg-background px-2 text-xs text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
          aria-label={`Máximo de semanas de ${memberName}`}
        >
          <option value="2">2 (14 días)</option>
          <option value="3">3 (21 días)</option>
        </select>
      </label>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="cursor-pointer gap-1.5"
        disabled={isPending}
        onClick={save}
      >
        {isPending ? <Loader2Icon className="size-3.5 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden /> : <SaveIcon className="size-3.5" aria-hidden />}
        Guardar
      </Button>
    </div>
  )
}