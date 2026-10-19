"use client"

import { useState } from "react"
import { Loader2Icon } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import {
  ATTENDANCE_JUSTIFICATION_TYPES,
  ATTENDANCE_JUSTIFICATION_TYPE_LABEL,
  type AttendanceJustificationType,
} from "@/lib/domain/attendance"

export type JustifyResult = { ok: true } | { ok: false; error: string }

/**
 * Diálogo de justificación de inasistencia: tipo predefinido + texto libre.
 * Compartido por el panel del supervisor y la card de ausentes del PM; cada
 * caller inyecta su action en `onSubmit`.
 */
export function AbsenceJustificationDialog({
  open,
  onOpenChange,
  subjectName,
  initialType = "license",
  initialMotive = "",
  onSubmit,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  subjectName: string
  initialType?: AttendanceJustificationType
  initialMotive?: string
  onSubmit: (type: AttendanceJustificationType, motive: string) => Promise<JustifyResult>
}) {
  const [type, setType] = useState<AttendanceJustificationType>(initialType)
  const [motive, setMotive] = useState(initialMotive)
  const [pending, setPending] = useState(false)

  async function submit() {
    if (!motive.trim()) return
    setPending(true)
    const result = await onSubmit(type, motive.trim())
    setPending(false)
    if (result.ok) {
      onOpenChange(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Justificar inasistencia</DialogTitle>
          <DialogDescription>
            Dejá constancia de por qué <span className="font-medium text-foreground">{subjectName}</span> no ingresó.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="justify-type">Tipo</Label>
            <Select
              value={type}
              onValueChange={(value) => setType(value as AttendanceJustificationType)}
              items={ATTENDANCE_JUSTIFICATION_TYPES.map((t) => ({
                value: t,
                label: ATTENDANCE_JUSTIFICATION_TYPE_LABEL[t],
              }))}
            >
              <SelectTrigger id="justify-type" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ATTENDANCE_JUSTIFICATION_TYPES.map((t) => (
                  <SelectItem key={t} value={t}>
                    {ATTENDANCE_JUSTIFICATION_TYPE_LABEL[t]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="justify-motive">Motivo</Label>
            <Textarea
              id="justify-motive"
              value={motive}
              onChange={(event) => setMotive(event.target.value)}
              placeholder="Detalle libre de la ausencia…"
              rows={3}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={pending}>
            Cancelar
          </Button>
          <Button onClick={submit} disabled={pending || !motive.trim()}>
            {pending ? (
              <Loader2Icon className="size-4 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden />
            ) : null}
            Guardar justificación
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
