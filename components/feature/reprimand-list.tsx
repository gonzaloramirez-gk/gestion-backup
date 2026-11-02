"use client"

import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { Loader2Icon, PencilIcon, Trash2Icon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { deleteReprimandAction, updateReprimandAction } from "@/lib/actions/reprimands"
import { REPRIMAND_NOTE_MAX_LENGTH, type Reprimand } from "@/lib/domain"

type ReprimandListProps =
  | {
      /** Vista dinámica del miembro: mutaciones por server action con el tenant. */
      mode: "supervisor"
      memberId: string
      reprimands: Reprimand[]
      emptyMessage: string
    }
  | {
      /** Vista dinámica del matcheador: mutaciones por la API PM-only. */
      mode: "pm"
      reprimands: Reprimand[]
      emptyMessage: string
    }

type MutationResult = { ok: true } | { ok: false; error: string }

/** "30 oct 2026, 10:15" — timestamp de carga/edición en ART. */
function formatTimestamp(iso: string): string {
  return new Date(iso).toLocaleString("es-AR", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "America/Argentina/Buenos_Aires",
  })
}

/** "30 oct 2026" — fecha del apercibimiento (día único, sin rango). */
function formatDate(dateISO: string): string {
  return new Date(`${dateISO}T00:00:00`).toLocaleDateString("es-AR", {
    month: "short",
    day: "numeric",
    year: "numeric",
  })
}

async function pmMutation(
  id: string,
  method: "PATCH" | "DELETE",
  body?: { date: string; note: string },
): Promise<MutationResult> {
  try {
    const res = await fetch(`/api/pm/apercibimientos/${encodeURIComponent(id)}`, {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    })
    const payload = (await res.json().catch(() => null)) as { error?: string } | null
    if (!res.ok) {
      return { ok: false, error: payload?.error ?? "No se pudo actualizar el apercibimiento." }
    }
    return { ok: true }
  } catch {
    return { ok: false, error: "No se pudo actualizar el apercibimiento." }
  }
}

/**
 * Histórico de apercibimientos de una persona, con edición y baja LÓGICA.
 * El registro dado de baja deja de listarse pero queda en la DB para
 * auditoría (`deleted_at`/`deleted_by`).
 */
export function ReprimandList(props: ReprimandListProps) {
  if (props.reprimands.length === 0) {
    return <p className="px-3 py-6 text-center text-sm text-muted-foreground">{props.emptyMessage}</p>
  }

  return (
    <ul className="divide-y divide-foreground/5">
      {props.reprimands.map((reprimand) => (
        <ReprimandRow
          key={reprimand.id}
          reprimand={reprimand}
          mode={props.mode}
          memberId={props.mode === "supervisor" ? props.memberId : undefined}
        />
      ))}
    </ul>
  )
}

function ReprimandRow({
  reprimand,
  mode,
  memberId,
}: {
  reprimand: Reprimand
  mode: "supervisor" | "pm"
  memberId?: string
}) {
  const router = useRouter()
  const [editing, setEditing] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [date, setDate] = useState(reprimand.date)
  const [note, setNote] = useState(reprimand.note)
  const [formError, setFormError] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()

  const edited = reprimand.updatedAt !== reprimand.createdAt

  function save(event: React.FormEvent) {
    event.preventDefault()
    const trimmed = note.trim()
    if (!date) {
      setFormError("La fecha es obligatoria.")
      return
    }
    if (!trimmed) {
      setFormError("El motivo es obligatorio.")
      return
    }
    setFormError(null)
    startTransition(async () => {
      const result =
        mode === "supervisor" && memberId
          ? await updateReprimandAction({ memberId, id: reprimand.id, date, note: trimmed })
          : await pmMutation(reprimand.id, "PATCH", { date, note: trimmed })
      if (!result.ok) {
        setFormError(result.error)
        return
      }
      toast.success("Apercibimiento actualizado.")
      setEditing(false)
      router.refresh()
    })
  }

  function remove() {
    setConfirmOpen(false)
    startTransition(async () => {
      const result =
        mode === "supervisor" && memberId
          ? await deleteReprimandAction({ memberId, id: reprimand.id })
          : await pmMutation(reprimand.id, "DELETE")
      if (!result.ok) {
        toast.error(result.error)
        return
      }
      toast.success("Apercibimiento dado de baja.")
      router.refresh()
    })
  }

  if (editing) {
    return (
      <li className="py-3">
        <form onSubmit={save} className="grid gap-3 rounded-2xl bg-muted/40 p-4">
          <div className="grid gap-3 sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)]">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`reprimand-edit-date-${reprimand.id}`}>Fecha</Label>
              <Input
                id={`reprimand-edit-date-${reprimand.id}`}
                type="date"
                required
                value={date}
                onChange={(event) => setDate(event.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`reprimand-edit-note-${reprimand.id}`}>Motivo</Label>
              <Input
                id={`reprimand-edit-note-${reprimand.id}`}
                required
                maxLength={REPRIMAND_NOTE_MAX_LENGTH}
                value={note}
                onChange={(event) => setNote(event.target.value)}
              />
            </div>
          </div>
          {formError ? (
            <p role="alert" className="text-sm text-destructive">
              {formError}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" size="sm" disabled={isPending}>
              {isPending ? (
                <Loader2Icon className="size-4 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden />
              ) : null}
              Guardar cambios
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                setDate(reprimand.date)
                setNote(reprimand.note)
                setFormError(null)
                setEditing(false)
              }}
            >
              Cancelar
            </Button>
          </div>
        </form>
      </li>
    )
  }

  return (
    <li className="flex min-h-[44px] flex-wrap items-center justify-between gap-2 py-2">
      <div className="flex min-w-0 items-start gap-2">
        <span aria-hidden className="mt-1.5 size-2 shrink-0 rounded-full bg-reprimand" />
        <div className="min-w-0">
          <p className="min-w-0 truncate text-sm font-medium text-foreground" title={reprimand.note}>
            {reprimand.note}
          </p>
          <p className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
            {reprimand.createdByName ? `por ${reprimand.createdByName} · ` : ""}
            Creado {formatTimestamp(reprimand.createdAt)}
            {edited ? ` · Editado ${formatTimestamp(reprimand.updatedAt)}` : ""}
          </p>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <span className="mr-1 text-sm text-muted-foreground tabular-nums">
          {formatDate(reprimand.date)}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="Editar apercibimiento"
          disabled={isPending}
          onClick={() => setEditing(true)}
        >
          <PencilIcon className="size-4" aria-hidden />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="Dar de baja el apercibimiento"
          className="text-destructive hover:text-destructive"
          disabled={isPending}
          onClick={() => setConfirmOpen(true)}
        >
          <Trash2Icon className="size-4" aria-hidden />
        </Button>
      </div>

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>¿Dar de baja este apercibimiento?</AlertDialogTitle>
            <AlertDialogDescription>
              Deja de verse en las listas, pero el registro queda guardado para auditoría.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={remove} disabled={isPending}>
              {isPending ? (
                <Loader2Icon className="size-4 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden />
              ) : null}
              Dar de baja
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </li>
  )
}
