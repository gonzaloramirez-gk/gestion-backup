"use client"

import { useState, useTransition } from "react"
import { CheckIcon, Loader2Icon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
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
import { cn } from "@/lib/utils"
import { PersonAvatar } from "@/components/feature/person-avatar"
import { markAttendanceAction, unmarkAttendanceAction } from "@/lib/actions/attendance"
import type { Member } from "@/lib/domain"
import { todayISO } from "@/lib/domain/date"

type QuickAttendanceProps = {
  members: Member[]
  presentIds: string[]
}

/**
 * One-tap daily attendance: each member is a chip you toggle present/absent.
 * Marks persist for today; they also come from the automatic check-in
 * (person logs into /mis-tareas). Removing a mark asks for confirmation —
 * attendance may have been auto-registered by the user's own login.
 */
export function QuickAttendance({ members, presentIds }: QuickAttendanceProps) {
  const [present, setPresent] = useState<Set<string>>(() => new Set(presentIds))
  const [pendingId, setPendingId] = useState<string | null>(null)
  // Member whose attendance removal needs confirmation.
  const [confirmMember, setConfirmMember] = useState<Member | null>(null)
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

  if (members.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        Agregá miembros para empezar a marcar asistencia.
      </p>
    )
  }

  const count = present.size

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-1.5">
        {members.map((member) => {
          const isPresent = present.has(member.id)
          const isPending = pendingId === member.id

          return (
            <button
              key={member.id}
              type="button"
              onClick={() => toggle(member)}
              disabled={isPending}
              aria-pressed={isPresent}
              aria-label={`${isPresent ? "Quitar" : "Marcar"} presencia de ${member.name}`}
              className={cn(
                "group inline-flex cursor-pointer items-center gap-1.5 rounded-full py-1 pr-2.5 pl-1 text-xs font-medium ring-1 transition-all focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring/50",
                isPresent
                  ? "bg-green-500/10 text-green-700 ring-green-500/30 dark:text-green-300"
                  : "bg-muted/40 text-muted-foreground ring-foreground/10 hover:bg-muted",
              )}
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
            </button>
          )
        })}
      </div>

      <p className="text-xs text-muted-foreground" aria-live="polite">
        {count === 0
          ? "Nadie marcado todavía — tocá para registrar quién está activo."
          : `${count} de ${members.length} activos hoy. La asistencia se marca sola cuando la persona entra a "Mis tareas".`}
      </p>

      <AlertDialog open={confirmMember !== null} onOpenChange={(open) => !open && setConfirmMember(null)}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>¿Quitar la asistencia de {confirmMember?.name ?? "este usuario"}?</AlertDialogTitle>
            <AlertDialogDescription>
              La asistencia pudo haberse marcado automáticamente cuando la persona entró a "Mis tareas" hoy. Si la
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
    </div>
  )
}
