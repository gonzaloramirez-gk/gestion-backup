"use client"

import { useState, useTransition } from "react"
import { CheckIcon, Loader2Icon } from "lucide-react"
import { toast } from "sonner"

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
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { cn } from "@/lib/utils"
import { PersonAvatar } from "@/components/feature/person-avatar"
import { AbsenceJustificationDialog } from "@/components/feature/absence-justification-dialog"
import {
  justifyAbsenceAction,
  markAttendanceAction,
  unmarkAttendanceAction,
  unjustifyAbsenceAction,
} from "@/lib/actions/attendance"
import {
  ATTENDANCE_JUSTIFICATION_TYPE_LABEL,
  type AttendanceJustificationType,
  type Member,
} from "@/lib/domain"

type JustificationInfo = { type: AttendanceJustificationType; motive: string }

type QuickAttendanceProps = {
  members: Member[]
  presentIds: string[]
  /** Justificaciones de inasistencia de hoy, indexadas por memberId. */
  justifications?: Record<string, JustificationInfo>
}

/**
 * One-tap daily attendance: each member is a chip you toggle present/absent.
 * Marks persist for today; they also come from the automatic check-in
 * (person logs into /mis-tareas). Removing a mark asks for confirmation —
 * attendance may have been auto-registered by the user's own login.
 *
 * Right-click (context menu) on a chip: marcar/quitar asistencia, justificar la
 * inasistencia (tipo predefinido + texto libre) o quitar la justificación.
 */
export function QuickAttendance({ members, presentIds, justifications = {} }: QuickAttendanceProps) {
  const [present, setPresent] = useState<Set<string>>(() => new Set(presentIds))
  const [justified, setJustified] = useState<Record<string, JustificationInfo>>(() => justifications)
  const [pendingId, setPendingId] = useState<string | null>(null)
  // Member whose attendance removal needs confirmation.
  const [confirmMember, setConfirmMember] = useState<Member | null>(null)
  // Member being justified (opens the dialog).
  const [justifyMember, setJustifyMember] = useState<Member | null>(null)
  const [, startTransition] = useTransition()

  function mark(member: Member) {
    setPendingId(member.id)
    setPresent((current) => {
      const next = new Set(current)
      next.add(member.id)
      return next
    })
    startTransition(async () => {
      const result = await markAttendanceAction(member.id)
      setPendingId(null)
      if (!result.ok) {
        setPresent((current) => {
          const next = new Set(current)
          next.delete(member.id)
          return next
        })
        toast.error(result.error)
      }
    })
  }

  function confirmRemove() {
    if (!confirmMember) return
    const member = confirmMember
    setConfirmMember(null)
    setPendingId(member.id)
    // Optimistic removal; roll back on error.
    setPresent((current) => {
      const next = new Set(current)
      next.delete(member.id)
      return next
    })
    startTransition(async () => {
      const result = await unmarkAttendanceAction(member.id)
      setPendingId(null)
      if (!result.ok) {
        setPresent((current) => {
          const next = new Set(current)
          next.add(member.id)
          return next
        })
        toast.error(result.error)
      }
    })
  }

  function toggle(member: Member) {
    const isPresent = present.has(member.id)
    if (isPresent) {
      // Removing may undo an automatic check-in — confirm first.
      setConfirmMember(member)
      return
    }
    mark(member)
  }

  function removeJustification(member: Member) {
    setPendingId(member.id)
    setJustified((current) => {
      const next = { ...current }
      delete next[member.id]
      return next
    })
    startTransition(async () => {
      const result = await unjustifyAbsenceAction(member.id)
      setPendingId(null)
      if (!result.ok) {
        setJustified((current) => ({ ...current, [member.id]: justified[member.id]! }))
        toast.error(result.error)
      } else {
        toast.success("Justificación quitada")
      }
    })
  }

  async function submitJustification(member: Member, type: AttendanceJustificationType, motive: string) {
    const result = await justifyAbsenceAction(member.id, type, motive)
    if (result.ok) {
      setJustified((current) => ({ ...current, [member.id]: { type, motive } }))
      toast.success("Inasistencia justificada")
      return { ok: true as const }
    }
    toast.error(result.error)
    return { ok: false as const, error: result.error }
  }

  if (members.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        Agregá miembros para empezar a marcar asistencia.
      </p>
    )
  }

  const count = present.size
  const justifiedCount = Object.keys(justified).length

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-1.5">
        {members.map((member) => {
          const isPresent = present.has(member.id)
          const isPending = pendingId === member.id
          const justification = justified[member.id]

          return (
            <ContextMenu key={member.id}>
              <ContextMenuTrigger
                render={
                  <button
                    type="button"
                    onClick={() => toggle(member)}
                    disabled={isPending}
                    aria-pressed={isPresent}
                    aria-label={`${isPresent ? "Quitar" : "Marcar"} presencia de ${member.name}`}
                    className={cn(
                      "group inline-flex cursor-pointer items-center gap-1.5 rounded-full py-1 pr-2.5 pl-1 text-xs font-medium ring-1 transition-all focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring/50",
                      isPresent
                        ? "bg-green-500/10 text-green-700 ring-green-500/30 dark:text-green-300"
                        : justification
                          ? "bg-amber-500/10 text-amber-700 ring-amber-500/30 dark:text-amber-300"
                          : "bg-muted/40 text-muted-foreground ring-foreground/10 hover:bg-muted",
                    )}
                  />
                }
              >
                {isPending || isPresent ? (
                  <span
                    className="flex size-6 items-center justify-center rounded-full text-[10px] font-semibold text-primary-foreground"
                    style={member.displayColor ? { backgroundColor: member.displayColor } : undefined}
                    aria-hidden
                  >
                    {isPending ? (
                      <Loader2Icon className="size-3 motion-safe:animate-spin motion-reduce:animate-none" />
                    ) : (
                      <CheckIcon className="size-3" />
                    )}
                  </span>
                ) : (
                  <PersonAvatar
                    name={member.name}
                    picture={member.picture}
                    displayColor={member.displayColor}
                    className="size-6 text-[10px]"
                  />
                )}
                <span className="whitespace-nowrap">{member.name}</span>
                {justification && !isPresent ? (
                  <span className="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                    {ATTENDANCE_JUSTIFICATION_TYPE_LABEL[justification.type]}
                  </span>
                ) : null}
              </ContextMenuTrigger>
              <ContextMenuContent className="w-56">
                {isPresent ? (
                  <ContextMenuItem onClick={() => setConfirmMember(member)}>Quitar asistencia</ContextMenuItem>
                ) : (
                  <ContextMenuItem onClick={() => mark(member)}>Marcar asistencia</ContextMenuItem>
                )}
                <ContextMenuSeparator />
                <ContextMenuItem onClick={() => setJustifyMember(member)}>
                  {justification ? "Editar justificación" : "Justificar inasistencia"}
                </ContextMenuItem>
                {justification ? (
                  <>
                    <ContextMenuItem
                      className="flex-col items-start gap-0.5 text-xs text-muted-foreground"
                      disabled
                    >
                      <span className="font-medium text-foreground">
                        {ATTENDANCE_JUSTIFICATION_TYPE_LABEL[justification.type]}
                      </span>
                      <span className="line-clamp-2 whitespace-normal">{justification.motive}</span>
                    </ContextMenuItem>
                    <ContextMenuItem
                      variant="destructive"
                      onClick={() => removeJustification(member)}
                    >
                      Quitar justificación
                    </ContextMenuItem>
                  </>
                ) : null}
              </ContextMenuContent>
            </ContextMenu>
          )
        })}
      </div>

      <p className="text-xs text-muted-foreground" aria-live="polite">
        {count === 0
          ? "Nadie marcado todavía — tocá para registrar quién está activo."
          : `${count} de ${members.length} activos hoy. La asistencia se marca sola cuando la persona entra a "Mis tareas".`}
        {justifiedCount > 0 ? ` ${justifiedCount} con inasistencia justificada.` : ""}
        {" Click derecho para justificar inasistencias."}
      </p>

      <AlertDialog open={confirmMember !== null} onOpenChange={(open) => !open && setConfirmMember(null)}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>¿Quitar la asistencia de {confirmMember?.name ?? "este usuario"}?</AlertDialogTitle>
            <AlertDialogDescription>
              La asistencia pudo haberse marcado automáticamente cuando la persona entró a &quot;Mis tareas&quot; hoy. Si la
              sacás, va a quedar como ausente. ¿Seguro?
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={confirmRemove}>
              Quitar asistencia
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {justifyMember ? (
        <AbsenceJustificationDialog
          key={justifyMember.id}
          open
          onOpenChange={(open) => !open && setJustifyMember(null)}
          subjectName={justifyMember.name}
          initialType={justified[justifyMember.id]?.type ?? "license"}
          initialMotive={justified[justifyMember.id]?.motive ?? ""}
          onSubmit={(type, motive) => submitJustification(justifyMember, type, motive)}
        />
      ) : null}
    </div>
  )
}
