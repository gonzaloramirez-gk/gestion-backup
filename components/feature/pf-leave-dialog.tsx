"use client"

/**
 * Modal de detalle de un evento PeopleForce (licencia violeta del timeline).
 * Compartido por supervisores (/calendar) y PM (calendarios por célula y tab
 * unificado): el timeline lo abre al clickear una barra PF con pfDetail.
 *
 * Contenido: nombre del miembro (lookup por memberId, con fallback al
 * employeeName del payload), tipo (leave_type crudo), rango starts_on →
 * ends_on en es-AR, comentario (respetando saltos de línea; "Sin comentario"
 * si vacío), aprobaciones INTERNAS únicamente (se excluye id 331174 Pamela —
 * invariante del repo) con chip de estado, y adjuntos en <details> (thumbnail
 * si el filename es imagen, fila con link si no; "Sin adjuntos" si vacío).
 * Las urls de PeopleForce expiran: se muestran tal cual, sin refresh.
 */
import { CalendarDaysIcon, MessageSquareTextIcon, PaperclipIcon, UserRoundIcon } from "lucide-react"

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { cn } from "@/lib/utils"
import type { PfLeaveDetail } from "@/lib/domain"

/**
 * Pamela (externa) NUNCA se muestra — invariante del repo (ver
 * PF_NEVER_COUNTS_APPROVER_ID en lib/services/peopleforce.ts). Constante
 * duplicada a propósito: este componente es client-safe y no puede importar
 * del service (traería el driver libsql al bundle del cliente).
 */
const EXCLUDED_APPROVER_ID = 331174

export type PfLeaveDialogData = {
  /** Nombre del miembro (lookup en members por memberId). */
  memberName: string
  /** leave_type crudo de PeopleForce (entry.note). */
  leaveType: string
  startsOn: string
  endsOn: string
  detail: PfLeaveDetail
}

/** ISO YYYY-MM-DD → "2 de septiembre de 2026" (parse local, sin corrimiento TZ). */
function formatLongDate(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number)
  if (!y || !m || !d) return iso
  return new Intl.DateTimeFormat("es-AR", { day: "numeric", month: "long", year: "numeric" }).format(
    new Date(y, m - 1, d),
  )
}

function isImageFilename(filename: string): boolean {
  return /\.(png|jpe?g|webp|gif)$/i.test(filename.trim())
}

/**
 * Allowlist for attachment href/src. attachments_json only string-filters
 * filename/url, so a javascript: URL would execute on click without this.
 * Legit PeopleForce URLs are https: — anything else renders as plain text.
 */
function isSafeAttachmentUrl(url: string): boolean {
  return url.startsWith("https://")
}

function approvalChipClass(state: string): string {
  const normalized = state.toLowerCase()
  if (normalized === "approved") return "bg-emerald-500/15 text-emerald-600 dark:text-emerald-300"
  if (normalized === "pending") return "bg-amber-500/15 text-amber-600 dark:text-amber-300"
  if (normalized === "rejected" || normalized === "withdrawn") return "bg-red-500/15 text-red-600 dark:text-red-300"
  return "bg-foreground/5 text-muted-foreground"
}

export function PfLeaveDialog({
  data,
  open,
  onOpenChange,
}: {
  data: PfLeaveDialogData | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const internalApprovals = (data?.detail.approvals ?? []).filter(
    (approval) => approval.id !== EXCLUDED_APPROVER_ID,
  )
  const attachments = data?.detail.attachments ?? []
  const comment = data?.detail.comment.trim() ?? ""

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{data?.memberName ?? "Licencia"}</DialogTitle>
          <DialogDescription>Detalle de la licencia de PeopleForce.</DialogDescription>
        </DialogHeader>
        {data ? (
          <div className="space-y-4">
            <ul className="space-y-2.5">
              <li className="flex items-center gap-2.5 text-sm">
                <UserRoundIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="font-medium text-foreground">{data.memberName}</span>
                <span className="rounded-full bg-violet-500/15 px-2 py-0.5 text-xs font-medium text-violet-600 dark:text-violet-300">
                  {data.leaveType || "Licencia"}
                </span>
              </li>
              <li className="flex items-center gap-2.5 text-sm text-muted-foreground">
                <CalendarDaysIcon className="size-4 shrink-0" aria-hidden />
                <span className="tabular-nums">
                  {formatLongDate(data.startsOn)} → {formatLongDate(data.endsOn)}
                </span>
              </li>
            </ul>

            <div className="space-y-1.5">
              <p className="flex items-center gap-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                <MessageSquareTextIcon className="size-3.5" aria-hidden />
                Comentario
              </p>
              {comment ? (
                <p className="text-sm whitespace-pre-line text-foreground">{comment}</p>
              ) : (
                <p className="text-sm text-muted-foreground">Sin comentario</p>
              )}
            </div>

            <div className="space-y-1.5">
              <p className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Aprobaciones</p>
              {internalApprovals.length === 0 ? (
                <p className="text-sm text-muted-foreground">Sin aprobaciones internas registradas.</p>
              ) : (
                <ul className="space-y-1.5">
                  {internalApprovals.map((approval) => (
                    <li key={approval.id} className="flex items-center gap-2 text-sm">
                      <span className="font-medium text-foreground">{approval.name || `Aprobador ${approval.id}`}</span>
                      <span
                        className={cn(
                          "rounded-full px-2 py-0.5 text-xs font-medium",
                          approvalChipClass(approval.state),
                        )}
                      >
                        {approval.state || "—"}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="space-y-1.5">
              <p className="flex items-center gap-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                <PaperclipIcon className="size-3.5" aria-hidden />
                Adjuntos
              </p>
              {attachments.length === 0 ? (
                <p className="text-sm text-muted-foreground">Sin adjuntos</p>
              ) : (
                <details className="rounded-lg bg-muted/40 px-3 py-2">
                  <summary className="cursor-pointer text-sm font-medium text-foreground">
                    Adjuntos ({attachments.length})
                  </summary>
                  <ul className="mt-2 space-y-2">
                    {attachments.map((attachment) => (
                      <li key={attachment.url}>
                        {!isSafeAttachmentUrl(attachment.url) ? (
                          <span className="truncate text-sm text-foreground">{attachment.filename}</span>
                        ) : isImageFilename(attachment.filename) ? (
                          <a href={attachment.url} target="_blank" rel="noreferrer" title={attachment.filename}>
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img
                              src={attachment.url}
                              alt={attachment.filename}
                              loading="lazy"
                              className="max-h-40 rounded-md object-cover ring-1 ring-foreground/10"
                            />
                          </a>
                        ) : (
                          <span className="flex items-center justify-between gap-2 text-sm">
                            <span className="min-w-0 truncate text-foreground">{attachment.filename}</span>
                            <a
                              href={attachment.url}
                              target="_blank"
                              rel="noreferrer"
                              className="shrink-0 underline underline-offset-2 hover:text-foreground"
                            >
                              Abrir
                            </a>
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                  <p className="mt-2 text-xs text-muted-foreground">Los enlaces de PeopleForce pueden expirar.</p>
                </details>
              )}
            </div>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
