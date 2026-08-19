"use client"

/**
 * Campana de notificaciones (auto-notifications, Fase 1).
 *
 * Badge con el conteo de no leídas + panel popover (no leídas primero, últimas
 * N). Polling GET /api/notifications cada 60s (patrón sync-watcher; 60s para
 * cuidar el free tier de Vercel): cuando el conteo SUBE → toast sonner. Abrir
 * una notif la marca leída (server action) y el badge decrementa. Montado en
 * AppNav — solo sesiones de usuario (supervisor/PM); una persona sin cuenta
 * nunca lo ve.
 */
import { useEffect, useRef, useState } from "react"
import { BellIcon, CheckCheckIcon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Switch } from "@/components/ui/switch"
import { markAllNotificationsReadAction, markNotificationReadAction } from "@/lib/actions/notifications"
import { formatArgDateTime } from "@/lib/domain/date"
import { newNotificationIds } from "@/lib/domain/notification"
import { cn } from "@/lib/utils"
import type { Notification } from "@/lib/domain"
import { useNativeNotifications } from "./use-native-notifications"

const POLL_INTERVAL_MS = 60_000
const MAX_VISIBLE = 20
/** Ventana del marker multi-pestaña: no duplicar la misma notif nativa. */
const NATIVE_TTL_MS = 90_000

type NotificationsPayload = { notifications: Notification[]; unreadCount: number }

const SEVERITY_DOT: Record<Notification["severity"], string> = {
  info: "bg-sky-400",
  warning: "bg-amber-400",
  critical: "bg-red-500",
}

function titleOf(notification: Notification): string {
  switch (notification.type) {
    case "late-login":
      return "Login tardío"
    case "unmatched":
      return "Login sin emparejar"
    case "ip-change":
      return "Cambio de IP"
    case "location-change":
      return "Cambio de ubicación"
    case "gap":
      return "Bache largo detectado"
    case "sync-error":
      return "Error de sincronización"
  }
}

function descriptionOf(notification: Notification): string {
  const meta = notification.metadata
  switch (notification.type) {
    case "late-login":
      return `${String(meta.displayName ?? "")} ingresó a las ${String(meta.hourART ?? "")}`
    case "unmatched": {
      const ip = meta.ip ? ` desde ${String(meta.ip)}` : ""
      return `${String(meta.email ?? "")} (${String(meta.hourART ?? "")})${ip}`
    }
    case "ip-change":
      return `${String(meta.displayName ?? "")}: IP nueva ${String(meta.newIp ?? "")}`
    case "location-change":
      return `${String(meta.displayName ?? "")}: ${String(meta.newLocation ?? "")}`
    case "gap": {
      const minutes = Math.round(Number(meta.seconds ?? 0) / 60)
      return `${String(meta.memberName ?? "")} — ${minutes} min sin actividad (${String(meta.taskTitle ?? "")})`
    }
    case "sync-error":
      return `${String(meta.taskTitle ?? "")}: ${String(meta.error ?? "")}`
  }
}

export function NotificationBell() {
  const [notifications, setNotifications] = useState<Notification[]>([])
  const [open, setOpen] = useState(false)
  const lastCount = useRef<number | null>(null)
  const timer = useRef<ReturnType<typeof setInterval> | null>(null)
  const seenIds = useRef<Set<string> | null>(null)
  const { supported, permission, enabled, setEnabled } = useNativeNotifications()
  const enabledRef = useRef(enabled)
  useEffect(() => {
    enabledRef.current = enabled
  }, [enabled])

  useEffect(() => {
    let stopped = false

    async function refresh() {
      try {
        const res = await fetch("/api/notifications", { cache: "no-store" })
        if (!res.ok) return
        const data: NotificationsPayload = await res.json()
        if (stopped) return
        setNotifications(data.notifications.slice(0, MAX_VISIBLE))
        // Toast sonner solo cuando el conteo SUBE entre polls (la carga
        // inicial no spamea con notifs ya existentes).
        if (lastCount.current !== null && data.unreadCount > lastCount.current) {
          const delta = data.unreadCount - lastCount.current
          toast.info(`Tenés ${delta} notificación${delta === 1 ? "" : "es"} nueva${delta === 1 ? "" : "s"}`)
        }
        lastCount.current = data.unreadCount

        // Notificación nativa: diff por ids sobre la lista COMPLETA (antes del
        // slice, para no perder ids > MAX_VISIBLE). El primer poll siembra el
        // baseline sin disparar (evita flood de no leídas viejas). Solo con la
        // pestaña oculta — la visible ya tiene toast + badge.
        const ids = data.notifications.map((n) => n.id)
        if (seenIds.current === null) {
          seenIds.current = new Set(ids)
        } else {
          const newIds = newNotificationIds([...seenIds.current], ids)
          if (newIds.length > 0) {
            seenIds.current = new Set([...seenIds.current, ...newIds])
            if (enabledRef.current && document.visibilityState === "hidden") {
              fireNativeNotification(data, newIds)
            }
          }
        }
      } catch {
        // Red caída o error transitorio: el próximo tick reintenta solo.
      }
    }

    function fireNativeNotification(data: NotificationsPayload, newIds: string[]) {
      // Marker multi-pestaña: si otra pestaña ya notificó este mismo id en la
      // ventana corta, no duplicar.
      const markerKey = "tracker:last-native-notification"
      const now = Date.now()
      const existing = localStorage.getItem(markerKey)
      if (existing) {
        const [markerId, markerTs] = existing.split(":")
        if (markerId === newIds[0] && Number(markerTs) > now - NATIVE_TTL_MS) return
      }
      localStorage.setItem(markerKey, `${newIds[0]}:${now}`)

      const latest = data.notifications.find((n) => n.id === newIds[0])
      const extra = newIds.length - 1
      const title = latest ? titleOf(latest) : "Notificación nueva"
      const body = latest
        ? `${descriptionOf(latest)}${extra > 0 ? ` (+${extra} más)` : ""}`
        : "Tenés notificaciones nuevas"
      navigator.serviceWorker.getRegistration().then((reg) => {
        if (reg) reg.showNotification(title, { body, tag: "tracker-notification" })
      })
    }

    refresh()
    timer.current = setInterval(refresh, POLL_INTERVAL_MS)
    return () => {
      stopped = true
      if (timer.current) clearInterval(timer.current)
    }
  }, [])

  async function openNotification(id: string) {
    await markNotificationReadAction(id)
    setNotifications((prev) => prev.filter((n) => n.id !== id))
    if (lastCount.current !== null) lastCount.current -= 1
  }

  async function markAllRead() {
    await markAllNotificationsReadAction()
    setNotifications([])
    lastCount.current = 0
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="relative size-8 rounded-full"
            aria-label={
              notifications.length > 0
                ? `Notificaciones (${notifications.length} sin leer)`
                : "Notificaciones"
            }
          >
            <BellIcon className="size-4" aria-hidden />
            {notifications.length > 0 && (
              <span className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-[10px] font-semibold text-destructive-foreground">
                {notifications.length > 99 ? "99+" : notifications.length}
              </span>
            )}
          </Button>
        }
      />
      <PopoverContent className="w-80 p-0" align="end" sideOffset={8}>
        <div className="flex items-center justify-between gap-2 px-3 pt-3 pb-1">
          <span className="text-sm font-medium">Notificaciones</span>
          {notifications.length > 0 && (
            <Button type="button" variant="ghost" size="xs" onClick={markAllRead}>
              <CheckCheckIcon className="size-3.5" aria-hidden />
              Marcar todas
            </Button>
          )}
        </div>
        <div className="max-h-80 overflow-y-auto px-1.5 pb-1.5">
          {notifications.length === 0 ? (
            <p className="px-2 py-6 text-center text-sm text-muted-foreground">
              No tenés notificaciones sin leer.
            </p>
          ) : (
            notifications.map((notification) => (
              <button
                key={notification.id}
                type="button"
                onClick={() => openNotification(notification.id)}
                className="flex w-full items-start gap-2 rounded-lg px-2 py-2 text-left transition-colors hover:bg-foreground/5"
              >
                <span
                  className={cn("mt-1.5 size-2 shrink-0 rounded-full", SEVERITY_DOT[notification.severity])}
                  aria-hidden
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{titleOf(notification)}</span>
                  <span className="block text-xs text-muted-foreground line-clamp-2">
                    {descriptionOf(notification)}
                  </span>
                  <span className="mt-0.5 block text-[11px] text-muted-foreground/70">
                    {formatArgDateTime(notification.createdAt)}
                  </span>
                </span>
              </button>
            ))
          )}
        </div>
        {supported && (
          <div className="flex items-center justify-between gap-2 border-t px-3 py-2">
            <span className="text-xs text-muted-foreground">Notificaciones de escritorio</span>
            <Switch
              checked={enabled}
              onCheckedChange={(next) => setEnabled(next)}
              aria-label="Notificaciones de escritorio"
              size="sm"
            />
          </div>
        )}
        {supported && permission === "denied" && (
          <p className="px-3 pb-2 text-[11px] text-muted-foreground/70">
            Permiso denegado — habilitalo en los ajustes del sitio del navegador.
          </p>
        )}
      </PopoverContent>
    </Popover>
  )
}
