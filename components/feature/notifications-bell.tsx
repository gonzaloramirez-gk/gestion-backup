"use client"

/**
 * Campana de notificaciones (auto-notifications, Fase 1).
 *
 * Badge con el conteo de no leídas + panel popover con dos vistas:
 *   - "Nuevas": no leídas primero (polling GET /api/notifications cada 300s,
 *     solo la pestaña líder visible fetchea; las demás aplican su broadcast).
 *     Latencia aceptada: una notif nueva tarda hasta 5 min en reflejarse con
 *     la pestaña en primer plano (el worker de la VPS igual las persiste; el
 *     badge es informativo). Con backoff de error el intervalo se estira
 *     hasta 600s si el endpoint falla. Abrir una notif la marca leída
 *     (server action) y el badge decrementa.
 *   - "Históricas": TODAS las del supervisor (leídas + no leídas), ordenadas
 *     por fecha desc y agrupadas por día. Un supervisor solo ve las de los
 *     usuarios de SUS células (refuerzo server-side por metadata.celula).
 *
 * Montado en AppNav — solo sesiones de usuario (supervisor/PM); una persona
 * sin cuenta nunca lo ve.
 */
import { useEffect, useRef, useState } from "react"
import { BellIcon, CheckCheckIcon, HistoryIcon, Loader2Icon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Switch } from "@/components/ui/switch"
import {
  getNotificationHistoryAction,
  markAllNotificationsReadAction,
  markNotificationReadAction,
} from "@/lib/actions/notifications"
import { formatArgDateTime } from "@/lib/domain/date"
import { newNotificationIds } from "@/lib/domain/notification"
import { cn } from "@/lib/utils"
import type { Notification } from "@/lib/domain"
import { useNativeNotifications } from "./use-native-notifications"

/**
 * Cadencia del poll de notificaciones: 300s. Turso factura por rows read y
 * este poll alimenta el badge (informativo): 300s mantiene la frescura
 * razonable con la mitad de lecturas que los 150s previos.
 */
const POLL_INTERVAL_MS = 300_000
const MAX_VISIBLE = 20
/** Ventana del marker multi-pestaña: no duplicar la misma notif nativa. */
const NATIVE_TTL_MS = 90_000
/** Lock de leader-election: una sola pestaña fetchea por navegador. */
const LEADER_KEY = "tracker:notifications-poll-leader"
/**
 * TTL del lock = 3× el poll. El líder lo renueva en cada ciclo (≤300s, o
 * ≤600s con backoff de error), siempre por debajo del TTL: ninguna seguidora
 * roba el liderazgo mientras el líder vive. Un líder muerto libera el lock
 * en ≤ 15 min.
 */
const LEADER_TTL_MS = POLL_INTERVAL_MS * 3
/**
 * Techo del backoff por error (600s): si /api/notifications falla, el
 * intervalo se duplica por fallo consecutivo hasta acá sin volver a martillar
 * el endpoint.
 */
const ERROR_POLL_CEILING_MS = POLL_INTERVAL_MS * 2
/** Fan-out del payload del líder hacia las pestañas seguidoras. */
const POLL_CHANNEL = "tracker:notifications-poll"

type PollBroadcast = { tabId: string; notifications: Notification[]; unreadCount: number }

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
    case "vpn-proxy":
      return "VPN o proxy detectado"
    case "gap":
      return "Bache largo detectado"
    case "bache-accumulated":
      return "Bache acumulado del día"
    case "productivity-hours":
      return "Horas de productividad"
    case "sync-error":
      return "Error de sincronización"
    case "meeting-new":
      return "Nueva reunión"
    case "meeting-now":
      return "En reunión"
    case "vacation-requested":
      return "Solicitud de vacaciones"
    case "vacation-approved":
      return "Vacaciones aprobadas"
    case "vacation-rejected":
      return "Vacaciones rechazadas"
  }
}

function formatRangeDate(dateISO: string): string {
  const [y, m, d] = dateISO.split("-").map(Number)
  return new Date(y, m - 1, d).toLocaleDateString("es-AR", { day: "numeric", month: "short" })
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
    case "vpn-proxy": {
      const what = meta.risk === "vpn" ? "VPN/proxy detectado" : "Conexión sospechosa"
      const where = [meta.country, meta.org].filter((v) => typeof v === "string" && v !== "").join(" · ")
      return `${String(meta.displayName ?? "")}: ${what}${where ? ` (${where})` : ""}`
    }
    case "gap": {
      const minutes = Math.round(Number(meta.seconds ?? 0) / 60)
      return `${String(meta.memberName ?? "")} — ${minutes} min sin actividad (${String(meta.taskTitle ?? "")})`
    }
    case "bache-accumulated": {
      const minutes = Math.round(Number(meta.seconds ?? 0) / 60)
      const breakdown = Array.isArray(meta.byInitiative)
        ? (meta.byInitiative as Array<{ initiative?: unknown; seconds?: unknown }>)
            .map((bucket) => `${String(bucket.initiative ?? "")} ${Math.round(Number(bucket.seconds ?? 0) / 60)} min`)
            .join(" · ")
        : ""
      return `${String(meta.memberName ?? "")} - ${minutes} min acumulados hoy${breakdown ? ` (${breakdown})` : ""}`
    }
    case "productivity-hours": {
      const verb = meta.event === "started" ? "activó" : "desactivó"
      const minutes = Number(meta.minutes ?? 0)
      const suffix = meta.event === "started" ? "" : ` (${minutes} min)`
      return `${String(meta.memberName ?? "")} ${verb} Horas de productividad a las ${String(meta.hourART ?? "")}${suffix}`
    }
    case "sync-error":
      return `${String(meta.taskTitle ?? "")}: ${String(meta.error ?? "")}`
    case "meeting-new":
      return `${String(meta.memberName ?? "")} tiene una reunión programada: ${String(meta.title ?? "sin título")}`
    case "meeting-now":
      return `${String(meta.memberName ?? "")} se encuentra en una reunión: ${String(meta.title ?? "sin título")}`
    case "vacation-requested": {
      const edited = meta.edited ? " (editado)" : ""
      return `${String(meta.memberName ?? "")} pidió vacaciones del ${formatRangeDate(String(meta.startDate ?? ""))} al ${formatRangeDate(String(meta.endDate ?? ""))}${edited}`
    }
    case "vacation-approved":
      return `Vacaciones de ${String(meta.memberName ?? "")} aprobadas (${formatRangeDate(String(meta.startDate ?? ""))} → ${formatRangeDate(String(meta.endDate ?? ""))})`
    case "vacation-rejected": {
      const reason = meta.reason ? ` — ${String(meta.reason)}` : ""
      return `Vacaciones de ${String(meta.memberName ?? "")} rechazadas (${formatRangeDate(String(meta.startDate ?? ""))} → ${formatRangeDate(String(meta.endDate ?? ""))})${reason}`
    }
  }
}

function NotificationItem({
  notification,
  onOpen,
}: {
  notification: Notification
  onOpen?: (id: string) => void
}) {
  return (
    <button
      type="button"
      onClick={onOpen ? () => onOpen(notification.id) : undefined}
      className={cn(
        "flex w-full items-start gap-2 rounded-lg px-2 py-2 text-left transition-colors",
        onOpen ? "hover:bg-foreground/5" : "cursor-default",
        notification.readAt && "opacity-60",
      )}
    >
      <span className={cn("mt-1.5 size-2 shrink-0 rounded-full", SEVERITY_DOT[notification.severity])} aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">{titleOf(notification)}</span>
        <span className="block text-xs text-muted-foreground line-clamp-2">{descriptionOf(notification)}</span>
        <span className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground/70">
          {formatArgDateTime(notification.createdAt)}
          {notification.readAt ? <CheckCheckIcon className="size-3" aria-hidden /> : null}
        </span>
      </span>
    </button>
  )
}

/** Agrupa la lista (ya ordenada por fecha desc) en "Hoy / Ayer / fecha". */
function groupByDay(list: Notification[]): Array<{ label: string; items: Notification[] }> {
  const art = (x: Date) => new Date(x.getTime() + 3 * 3600 * 1000)
  const sameDay = (a: Date, b: Date) =>
    a.getUTCFullYear() === b.getUTCFullYear() &&
    a.getUTCMonth() === b.getUTCMonth() &&
    a.getUTCDate() === b.getUTCDate()

  const groups: Array<{ label: string; items: Notification[] }> = []
  let lastKey = ""
  for (const notification of list) {
    const d = art(new Date(notification.createdAt))
    const key = d.toDateString()
    if (key !== lastKey) {
      lastKey = key
      let label: string
      if (sameDay(d, art(new Date()))) label = "Hoy"
      else if (sameDay(d, art(new Date(Date.now() - 86_400_000)))) label = "Ayer"
      else label = d.toLocaleDateString("es-AR", { weekday: "long", day: "numeric", month: "long" })
      groups.push({ label, items: [] })
    }
    groups[groups.length - 1].items.push(notification)
  }
  return groups
}

export function NotificationBell() {
  const [notifications, setNotifications] = useState<Notification[]>([])
  const [open, setOpen] = useState(false)
  const [view, setView] = useState<"nuevas" | "historicas">("nuevas")
  const [history, setHistory] = useState<Notification[] | null>(null)
  const [historyLoading, setHistoryLoading] = useState(false)
  const lastCount = useRef<number | null>(null)
  const seenIds = useRef<Set<string> | null>(null)
  const { supported, permission, enabled, setEnabled } = useNativeNotifications()
  const enabledRef = useRef(enabled)
  useEffect(() => {
    enabledRef.current = enabled
  }, [enabled])

  useEffect(() => {
    let stopped = false
    // Dedupe multi-pestaña (Vercel Fluid: un poller por navegador, no uno por
    // tab). La pestaña visible que sostiene el lock de localStorage fetchea y
    // difunde el payload por BroadcastChannel; las seguidoras lo aplican en
    // silencio. Sin localStorage o sin BroadcastChannel → polling por pestaña.
    const tabId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
    let storageOK = true
    try {
      localStorage.setItem("tracker:poll-probe", "1")
      localStorage.removeItem("tracker:poll-probe")
    } catch {
      storageOK = false
    }
    const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(POLL_CHANNEL) : null
    const dedupe = storageOK && channel !== null
    /** Timer del próximo poll (recursivo: el delay depende del backoff). */
    let pollTimer: ReturnType<typeof setTimeout> | null = null
    /** Fallos de fetch consecutivos (para el backoff por error). */
    let consecutiveErrors = 0

    function claimLeadership(): boolean {
      if (!storageOK) return true
      const now = Date.now()
      try {
        const existing = localStorage.getItem(LEADER_KEY)
        if (existing) {
          const separator = existing.lastIndexOf(":")
          const owner = existing.slice(0, separator)
          const expires = Number(existing.slice(separator + 1))
          if (owner !== tabId && Number.isFinite(expires) && expires > now) return false
        }
        localStorage.setItem(LEADER_KEY, `${tabId}:${now + LEADER_TTL_MS}`)
        return true
      } catch {
        return true
      }
    }

    function releaseLeadership(): void {
      if (!storageOK) return
      try {
        const existing = localStorage.getItem(LEADER_KEY)
        if (existing && existing.startsWith(`${tabId}:`)) localStorage.removeItem(LEADER_KEY)
      } catch {
        // Fallo efímero de storage: el lock expira solo por TTL.
      }
    }

    function applyPayload(data: NotificationsPayload, isFetcher: boolean) {
      setNotifications(data.notifications.slice(0, MAX_VISIBLE))
      // Toast sonner solo cuando el conteo SUBE entre polls (la carga
      // inicial no spamea con notifs ya existentes). Solo la pestaña que
      // fetchea toastea — las seguidoras aplican en silencio (sin duplicados).
      if (isFetcher && lastCount.current !== null && data.unreadCount > lastCount.current) {
        const delta = data.unreadCount - lastCount.current
        toast.info(`Tenés ${delta} notificación${delta === 1 ? "" : "es"} nueva${delta === 1 ? "" : "s"}`)
      }
      lastCount.current = data.unreadCount

      // Notificación nativa: diff por ids sobre la lista COMPLETA (antes del
      // slice, para no perder ids > MAX_VISIBLE). El primer poll siembra el
      // baseline sin disparar (evita flood de no leídas viejas).
      const ids = data.notifications.map((n) => n.id)
      if (seenIds.current === null) {
        seenIds.current = new Set(ids)
      } else {
        const newIds = newNotificationIds([...seenIds.current], ids)
        if (newIds.length > 0) {
          seenIds.current = new Set([...seenIds.current, ...newIds])
          // La pestaña que fetchea siempre está visible, así que la nativa la
          // dispara la seguidora oculta al recibir el broadcast (el marker
          // multi-pestaña evita duplicados en todos los casos).
          if (enabledRef.current && document.visibilityState === "hidden") {
            fireNativeNotification(data, newIds)
          }
        }
      }
    }

    async function fetchAndApply(): Promise<boolean> {
      try {
        const res = await fetch("/api/notifications", { cache: "no-store" })
        if (!res.ok) return false
        const data: NotificationsPayload = await res.json()
        if (stopped) return true
        applyPayload(data, true)
        channel?.postMessage({
          tabId,
          notifications: data.notifications,
          unreadCount: data.unreadCount,
        } satisfies PollBroadcast)
        return true
      } catch {
        // Red caída o error transitorio: el backoff de error espacia el retry.
        return false
      }
    }

    /** @returns true si este tick fetcheó y puede reprogramar según el resultado. */
    async function refresh(): Promise<boolean> {
      // Pausa en background: el fetch solo corre con la pestaña visible.
      // Al volver a visible, el listener de visibilitychange refresca ya.
      if (document.visibilityState !== "visible") return false
      if (dedupe && !claimLeadership()) return false
      const ok = await fetchAndApply()
      consecutiveErrors = ok ? 0 : consecutiveErrors + 1
      return true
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

    function onBroadcast(event: MessageEvent<PollBroadcast>) {
      const payload = event.data
      if (stopped || !payload || payload.tabId === tabId) return
      if (!Array.isArray(payload.notifications) || typeof payload.unreadCount !== "number") return
      applyPayload({ notifications: payload.notifications, unreadCount: payload.unreadCount }, false)
    }

    function onVisibilityChange() {
      if (document.visibilityState === "visible") {
        // Refresco inmediato al volver + reencauzar el timer a la cadencia
        // vigente (si veníamos con backoff de error, el éxito lo resetea).
        void refresh().finally(schedulePoll)
      } else {
        // Soltar el lock al ocultar: otra pestaña visible lo toma sin
        // esperar al TTL, y si no hay ninguna visible nadie fetchea.
        releaseLeadership()
      }
    }

    /** Programa el próximo poll: 300s, o backoff exponencial con techo si hay error. */
    function schedulePoll(): void {
      if (stopped) return
      // Una sola cadena de timers: reencauzar nunca deja un timer huérfano.
      if (pollTimer) {
        clearTimeout(pollTimer)
        pollTimer = null
      }
      const delay =
        consecutiveErrors > 0
          ? Math.min(POLL_INTERVAL_MS * 2 ** Math.min(consecutiveErrors, 3), ERROR_POLL_CEILING_MS)
          : POLL_INTERVAL_MS
      pollTimer = setTimeout(() => {
        pollTimer = null
        void refresh().finally(schedulePoll)
      }, delay)
    }

    channel?.addEventListener("message", onBroadcast)
    document.addEventListener("visibilitychange", onVisibilityChange)
    // Seed inicial (equivale al fetch de montaje de siempre): si otra
    // pestaña ya lidera, igual sembramos el badge una vez y después los
    // ticks siguen la elección — nunca un badge vacío por ser seguidor.
    if (document.visibilityState === "visible") void fetchAndApply()
    schedulePoll()
    return () => {
      stopped = true
      if (pollTimer) clearTimeout(pollTimer)
      document.removeEventListener("visibilitychange", onVisibilityChange)
      channel?.removeEventListener("message", onBroadcast)
      channel?.close()
      releaseLeadership()
    }
  }, [])

  async function loadHistory() {
    if (history !== null || historyLoading) return
    setHistoryLoading(true)
    const result = await getNotificationHistoryAction()
    setHistoryLoading(false)
    if (result.ok) setHistory(result.data)
    else toast.error(result.error)
  }

  function switchView(next: "nuevas" | "historicas") {
    setView(next)
    if (next === "historicas") void loadHistory()
  }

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

  const historyGroups = history ? groupByDay(history) : []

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
      <PopoverContent className="w-96 p-0" align="end" sideOffset={8}>
        <div className="flex items-center justify-between gap-2 border-b border-foreground/10 px-3 pt-2 pb-2">
          <div className="flex items-center gap-1 rounded-full bg-foreground/5 p-0.5">
            <button
              type="button"
              onClick={() => switchView("nuevas")}
              className={cn(
                "rounded-full px-3 py-1 text-xs font-medium transition-colors",
                view === "nuevas" ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
              )}
            >
              Nuevas{notifications.length > 0 ? ` (${notifications.length})` : ""}
            </button>
            <button
              type="button"
              onClick={() => switchView("historicas")}
              className={cn(
                "rounded-full px-3 py-1 text-xs font-medium transition-colors",
                view === "historicas" ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
              )}
            >
              Históricas
            </button>
          </div>
          {view === "nuevas" && notifications.length > 0 ? (
            <Button type="button" variant="ghost" size="sm" className="h-7 gap-1 px-2 text-xs" onClick={markAllRead}>
              <CheckCheckIcon className="size-3.5" aria-hidden />
              Marcar todas
            </Button>
          ) : null}
        </div>

        {view === "nuevas" ? (
          notifications.length === 0 ? (
            <p className="px-3 py-6 text-center text-sm text-muted-foreground">
              No tenés notificaciones sin leer.
            </p>
          ) : (
            <ScrollArea className="max-h-80">
              <div className="p-1.5">
                {notifications.map((notification) => (
                  <NotificationItem key={notification.id} notification={notification} onOpen={openNotification} />
                ))}
              </div>
            </ScrollArea>
          )
        ) : historyLoading ? (
          <div className="flex justify-center py-8">
            <Loader2Icon className="size-5 motion-safe:animate-spin motion-reduce:animate-none text-muted-foreground" aria-hidden />
          </div>
        ) : history === null || history.length === 0 ? (
          <div className="px-3 py-8 text-center">
            <HistoryIcon className="mx-auto size-6 text-muted-foreground" aria-hidden />
            <p className="mt-2 text-sm text-muted-foreground">Todavía no hay notificaciones históricas.</p>
          </div>
        ) : (
          <ScrollArea className="max-h-96">
            <div className="p-1.5">
              {historyGroups.map((group) => (
                <div key={group.label} className="mb-2">
                  <p className="flex items-center gap-2 px-2 py-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    {group.label}
                    <span className="rounded-full bg-foreground/5 px-1.5 py-px text-[10px] font-medium text-muted-foreground">
                      {group.items.length}
                    </span>
                  </p>
                  <div className="space-y-0.5">
                    {group.items.map((notification) => (
                      <NotificationItem key={notification.id} notification={notification} />
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </ScrollArea>
        )}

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
