"use client"

import { useRef, useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { Loader2Icon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { createReprimandAction } from "@/lib/actions/reprimands"
import { todayISO } from "@/lib/domain/date"
import { REPRIMAND_NOTE_MAX_LENGTH } from "@/lib/domain/reprimands"
import type { Member } from "@/lib/domain"

type ReprimandFormProps =
  | {
      /** Supervisor: carga por miembro del tenant (server action). */
      kind: "supervisor"
      members: Member[]
      /** Miembro fijo (vista dinámica del miembro); si falta, se elige. */
      memberId?: string
    }
  | {
      /** PM: carga contra la persona global de la vista del matcheador. */
      kind: "pm"
      personId: string
      /** Nombre visible, solo para los toasts. */
      personName?: string
    }

/**
 * Form de carga de un apercibimiento: una sola fecha (sin fecha de fin) y
 * motivo obligatorio. No crea `time_off`: el registro va a su propia tabla.
 *
 * - Supervisor: `createReprimandAction` (miembro del tenant, persona global).
 * - PM: `POST /api/pm/apercibimientos` (ruta PM-only, persona global).
 */
export function ReprimandForm(props: ReprimandFormProps) {
  const router = useRouter()
  const formRef = useRef<HTMLFormElement>(null)
  const [isPending, startTransition] = useTransition()
  const fixedMemberId = props.kind === "supervisor" ? props.memberId : undefined
  const [memberId, setMemberId] = useState(fixedMemberId ?? "")
  const [date, setDate] = useState(() => todayISO())
  const [note, setNote] = useState("")
  const [formError, setFormError] = useState<string | null>(null)

  const members = props.kind === "supervisor" ? props.members : []
  const selectedMemberId = fixedMemberId ?? memberId
  const selectedMember = members.find((member) => member.id === selectedMemberId)
  const targetLabel =
    props.kind === "pm" ? (props.personName ?? "la persona") : (selectedMember?.name ?? "el miembro")

  function submit(event: React.FormEvent) {
    event.preventDefault()
    if (!date) {
      setFormError("Indicá la fecha del apercibimiento.")
      return
    }
    if (!note.trim()) {
      setFormError("El motivo es obligatorio.")
      return
    }
    if (props.kind === "supervisor" && !selectedMemberId) {
      setFormError("Elegí a quién corresponde el apercibimiento.")
      return
    }
    setFormError(null)

    startTransition(async () => {
      if (props.kind === "supervisor") {
        const result = await createReprimandAction({
          memberId: selectedMemberId,
          date,
          note: note.trim(),
        })
        if (!result.ok) {
          setFormError(result.error)
          return
        }
        toast.success(`Apercibimiento registrado para ${targetLabel}.`)
        setNote("")
        formRef.current?.reset()
        setDate(todayISO())
        router.refresh()
        return
      }

      try {
        const res = await fetch("/api/pm/apercibimientos", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ personId: props.personId, date, note: note.trim() }),
        })
        const body = (await res.json().catch(() => null)) as { error?: string } | null
        if (!res.ok) {
          setFormError(body?.error ?? "No se pudo registrar el apercibimiento.")
          return
        }
        toast.success(`Apercibimiento registrado para ${targetLabel}.`)
        setNote("")
        formRef.current?.reset()
        setDate(todayISO())
        router.refresh()
      } catch {
        setFormError("No se pudo registrar el apercibimiento.")
      }
    })
  }

  return (
    <form ref={formRef} onSubmit={submit} className="grid gap-4">
      {props.kind === "supervisor" && !fixedMemberId ? (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="reprimand-member">Miembro</Label>
          <Select
            value={memberId}
            onValueChange={(value) => setMemberId(value ?? "")}
            items={members.map((member) => ({ value: member.id, label: member.name }))}
          >
            <SelectTrigger id="reprimand-member" aria-label="Miembro" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {members.map((member) => (
                <SelectItem key={member.id} value={member.id}>
                  {member.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : null}

      <div className="flex flex-col gap-1.5">
        <Label htmlFor="reprimand-date">Fecha</Label>
        <Input
          id="reprimand-date"
          type="date"
          required
          value={date}
          onChange={(event) => setDate(event.target.value)}
        />
      </div>

      <div className="flex flex-col gap-1.5">
        <Label htmlFor="reprimand-note">Motivo</Label>
        <Input
          id="reprimand-note"
          required
          maxLength={REPRIMAND_NOTE_MAX_LENGTH}
          placeholder="Motivo del apercibimiento…"
          value={note}
          onChange={(event) => setNote(event.target.value)}
        />
      </div>

      {formError ? (
        <p role="alert" className="text-sm text-destructive">
          {formError}
        </p>
      ) : null}

      <div>
        <Button type="submit" disabled={isPending}>
          {isPending ? (
            <Loader2Icon className="size-4 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden />
          ) : null}
          Registrar apercibimiento
        </Button>
      </div>
    </form>
  )
}
