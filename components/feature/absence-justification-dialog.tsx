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
  type AttendanceJustification,
  type AttendanceJustificationType,
} from "@/lib/domain/attendance"

export type JustifyResult = { ok: true } | { ok: false; error: string }

/**
 * Detalle read-only de una justificación (tipo, motivo, fecha, autor). Lo usan
 * los diálogos "Ver detalle" de la card de ausentes y de tardíos del PM.
 */
export function JustificationDetail({ justification }: { justification: AttendanceJustification & { authorName?: string | null } }) {
  return (
    <dl className="space-y-3 text-sm">
      {justification.type ? (
        <div className="space-y-0.5">
          <dt className="text-xs font-medium text-muted-foreground">Tipo</dt>
          <dd className="text-foreground">{ATTENDANCE_JUSTIFICATION_TYPE_LABEL[justification.type]}</dd>
        </div>
      ) : null}
      <div className="space-y-0.5">
        <dt className="text-xs font-medium text-muted-foreground">Motivo</dt>
        <dd className="whitespace-pre-wrap text-foreground">{justification.motive}</dd>
      </div>
      <div className="space-y-0.5">
        <dt className="text-xs font-medium text-muted-foreground">Fecha</dt>
        <dd className="tabular-nums text-foreground">{justification.date}</dd>
      </div>
      {justification.authorName ? (
        <div className="space-y-0.5">
          <dt className="text-xs font-medium text-muted-foreground">Registrada por</dt>
          <dd className="text-foreground">{justification.authorName}</dd>
        </div>
      ) : null}
    </dl>
  )
}

/**
 * Diálogo de justificación de inasistencia: tipo predefinido + texto libre.
 * Compartido por el panel del supervisor y la card de ausentes del PM; cada
 * caller inyecta su action en `onSubmit`.
 */
export function AbsenceJustificationDialog({
  open,
  onOpenChange,
  subjectName,
  title = "Justificar inasistencia",
  description,
  showType = true,
  initialType = "license",
  initialMotive = "",
  onSubmit,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  subjectName: string
  /** Título del diálogo (inasistencia por default; el tardío pasa el suyo). */
  title?: string
  /** Texto de ayuda; undefined = default de inasistencia, null = sin descripción. */
  description?: string | null
  /** false = solo motivo (ingreso tardío): sin selector de tipo. */
  showType?: boolean
  initialType?: AttendanceJustificationType
  initialMotive?: string
  onSubmit: (type: AttendanceJustificationType | null, motive: string) => Promise<JustifyResult>
}) {
  const [type, setType] = useState<AttendanceJustificationType>(initialType)
  const [motive, setMotive] = useState(initialMotive)
  const [pending, setPending] = useState(false)

  async function submit() {
    if (!motive.trim()) return
    setPending(true)
    const result = await onSubmit(showType ? type : null, motive.trim())
    setPending(false)
    if (result.ok) {
      onOpenChange(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description === null ? null : description ? (
            <DialogDescription>{description}</DialogDescription>
          ) : (
            <DialogDescription>
              Dejá constancia de por qué <span className="font-medium text-foreground">{subjectName}</span> no ingresó.
            </DialogDescription>
          )}
        </DialogHeader>
        <div className="space-y-4">
          {showType ? (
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
          ) : null}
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
