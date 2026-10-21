"use client"

/**
 * Formulario de una iniciativa (una card por perfil habilitado).
 *
 * Simple a propósito: bu/track/activity vienen fijos desde el perfil del
 * server (no se eligen ni se pueden falsificar), y los campos numéricos son
 * los que pide esa actividad. Después de guardar, la card pasa a modo lectura
 * con "Guardado" y un botón para editar.
 *
 * Nada de estados de sincronización: el espejo a la planilla es invisible.
 */
import { useActionState, useState } from "react"
import { CheckIcon, PencilIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { saveManualLoadAction } from "@/lib/actions/manual-loads"
import {
  ACTIVITY_FIELDS,
  ACTIVITY_LABELS,
  FIELD_LABELS,
  type ManualLoadActivity,
  type ManualLoadFormState,
  type ManualLoadValues,
} from "@/lib/domain/manual-loads"

const initialState: ManualLoadFormState = { status: "idle" }

export function ManualLoadCard({
  bu,
  track,
  activity,
  teamOwner,
  initial,
}: {
  bu: string
  track: string
  activity: ManualLoadActivity
  teamOwner: string
  /** Valores ya guardados hoy, o null si todavía no cargó. */
  initial: ManualLoadValues | null
}) {
  const [state, formAction, pending] = useActionState(saveManualLoadAction, initialState)
  const [editing, setEditing] = useState(initial === null)
  const [dismissedSave, setDismissedSave] = useState(false)
  const fields = ACTIVITY_FIELDS[activity]
  // Sin efecto ni setState post-acción: el guardado exitoso MANDA (view), y
  // si no, manda el estado local del botón "Editar". El remount por key con
  // datos frescos (revalidatePath) deja el formulario con los valores nuevos.
  // `dismissedSave` evita un botón muerto si el remount no llegara.
  const savedValues = state.status === "saved" ? state.values : null
  const showSaved = savedValues !== null && !dismissedSave
  const values = showSaved ? savedValues : initial
  const view = showSaved || (initial !== null && !editing)

  return (
    <section className="space-y-4 rounded-3xl bg-card p-6 text-card-foreground ring-1 ring-foreground/5 shadow-[0_1px_2px_rgba(0,0,0,0.04)]">
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-base font-semibold tracking-tight text-foreground">
            {bu} · {track}
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {ACTIVITY_LABELS[activity]} · {teamOwner}
          </p>
        </div>
        {view ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-foreground/5 px-2.5 py-1 text-xs font-medium text-muted-foreground">
            <CheckIcon className="size-3.5" aria-hidden />
            Guardado
          </span>
        ) : null}
      </header>

      {view && values ? (
        <>
          <dl className="grid grid-cols-2 gap-3">
            {fields.map((field) => (
              <div key={field} className="rounded-xl bg-foreground/[0.03] px-3 py-2.5">
                <dt className="text-xs font-medium text-muted-foreground">{FIELD_LABELS[field]}</dt>
                <dd className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">
                  {values[field] ?? "—"}
                </dd>
              </div>
            ))}
          </dl>

          <Button
            type="button"
            variant="outline"
            className="h-9 w-full cursor-pointer gap-1.5"
            onClick={() => {
              setDismissedSave(true)
              setEditing(true)
            }}
          >
            <PencilIcon className="size-3.5" aria-hidden />
            Editar
          </Button>
        </>
      ) : (
        <form action={formAction} className="space-y-4">
          <input type="hidden" name="bu" value={bu} />
          <input type="hidden" name="track" value={track} />
          <input type="hidden" name="activity" value={activity} />

          <div className="grid grid-cols-2 gap-3">
            {fields.map((field) => (
              <label key={field} className="space-y-1.5">
                <span className="block text-xs font-medium text-muted-foreground">
                  {FIELD_LABELS[field]}
                </span>
                <Input
                  name={field}
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder="0"
                  defaultValue={initial?.[field] ?? ""}
                  className="h-11 rounded-xl text-lg font-semibold tabular-nums"
                />
                {activity === "reverse_search" && field === "found" ? (
                  <span className="block text-[11px] leading-tight text-muted-foreground">
                    Opcional: se calcula como cantidad − no encontradas.
                  </span>
                ) : null}
              </label>
            ))}
          </div>

          {state.status === "error" ? (
            <ul className="space-y-1 rounded-xl bg-destructive/10 p-3 text-xs text-destructive ring-1 ring-destructive/20">
              {state.errors.map((error) => (
                <li key={error}>{error}</li>
              ))}
            </ul>
          ) : null}

          <Button type="submit" disabled={pending} className="h-10 w-full cursor-pointer">
            {pending ? "Guardando…" : "Guardar"}
          </Button>
        </form>
      )}
    </section>
  )
}
