"use client"

/**
 * Auto-refresh vivo: consulta /api/sync-status cada `intervalMs`
 * (default 300s — el worker emite cambios cada 5 min como máximo, así que
 * chequear más seguido solo suma invocations sin frescura visible) pero
 * SOLO con la pestaña visible y SOLO desde la pestaña líder (leader-election
 * por localStorage + BroadcastChannel, mismo patrón que notifications-bell;
 * sin storage/channel se degrada a polling por pestaña). Cuando la versión
 * combinada de datos cambia (sync de planillas O entregas Supabase del
 * worker de la VPS), hace router.refresh() con jitter aleatorio 0-30s para
 * no re-SSR force-dynamic en simultáneo desde varias tabs. Si no cambió,
 * no hace nada.
 *
 * - Sin spam: silencioso, sin toasts, sin UI (renderiza null).
 * - Sin gasto en background: con la pestaña oculta no fetchea; al volver
 *   a visible chequea de inmediato (listener de visibilitychange).
 * - No borra input del usuario: router.refresh() re-renderiza los server
 *   components preservando el estado de los client components — los forms
 *   con estado local (búsqueda, filtros, inputs) sobreviven al refresh.
 */
import { useRouter } from "next/navigation"
import { useEffect, useRef } from "react"

type SyncStatus = { lastSyncedAt: string | null; dataVersion?: string | null }

const POLL_INTERVAL_MS = 300_000
/** Jitter del refresh para no re-SSR en simultáneo desde varias tabs. */
const REFRESH_JITTER_MAX_MS = 30_000
/** Lock de leader-election: una sola pestaña fetchea por navegador. */
const LEADER_KEY = "tracker:sync-watcher-leader"
/** Fan-out de la versión del líder hacia las pestañas seguidoras. */
const POLL_CHANNEL = "tracker:sync-watcher"

type Seen = { scheme: "version" | "legacy"; value: string | null }

type SyncBroadcast = { tabId: string; version: Seen }

export function SyncWatcher({
  intervalMs = POLL_INTERVAL_MS,
  initialLastSyncedAt = null,
  initialDataVersion = null,
}: {
  intervalMs?: number
  initialLastSyncedAt?: string | null
  initialDataVersion?: string | null
}) {
  const router = useRouter()
  // Baseline: la versión combinada manda; la legacy solo existe para
  // callers que aún no pasan dataVersion (la primera observación la adopta
  // en silencio, sin refresh espurio recién montado).
  const seen = useRef<Seen>(
    initialDataVersion != null
      ? { scheme: "version", value: initialDataVersion }
      : { scheme: "legacy", value: initialLastSyncedAt },
  )
  const timer = useRef<ReturnType<typeof setInterval> | null>(null)

  useEffect(() => {
    let stopped = false
    const tabId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
    let storageOK = true
    try {
      localStorage.setItem("tracker:sync-probe", "1")
      localStorage.removeItem("tracker:sync-probe")
    } catch {
      storageOK = false
    }
    const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(POLL_CHANNEL) : null
    const dedupe = storageOK && channel !== null
    const refreshTimer = { current: null as ReturnType<typeof setTimeout> | null }

    function serverSeen(data: SyncStatus): Seen {
      if (data.dataVersion != null) return { scheme: "version", value: data.dataVersion }
      return { scheme: "legacy", value: data.lastSyncedAt }
    }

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
        localStorage.setItem(LEADER_KEY, `${tabId}:${now + intervalMs}`)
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

    function scheduleRefresh(): void {
      if (stopped || refreshTimer.current) return
      refreshTimer.current = setTimeout(() => {
        refreshTimer.current = null
        if (!stopped) router.refresh()
      }, Math.random() * REFRESH_JITTER_MAX_MS)
    }

    function applyVersion(current: Seen, isFetcher: boolean): void {
      const prev = seen.current
      // Primera observación o cambio de esquema: adoptar sin refresh (la
      // página recién hizo SSR fresco; refrescar sería trabajo inútil).
      if (prev.value === null || prev.scheme !== current.scheme) {
        seen.current = current
        return
      }
      if (current.value !== prev.value) {
        seen.current = current
        scheduleRefresh()
        if (isFetcher) {
          channel?.postMessage({ tabId, version: current } satisfies SyncBroadcast)
        }
      }
    }

    async function fetchAndApply() {
      try {
        const res = await fetch("/api/sync-status", { cache: "no-store" })
        if (!res.ok) return
        const data: SyncStatus = await res.json()
        if (stopped) return
        applyVersion(serverSeen(data), true)
      } catch {
        // Red caída o error transitorio: el próximo tick reintenta solo.
      }
    }

    async function check() {
      // Solo pestaña visible: en background no se fetchea nada.
      if (document.visibilityState !== "visible") return
      if (dedupe && !claimLeadership()) return
      await fetchAndApply()
    }

    function onBroadcast(event: MessageEvent<SyncBroadcast>) {
      const payload = event.data
      if (stopped || !payload || payload.tabId === tabId) return
      if (!payload.version || typeof payload.version.value === "undefined") return
      applyVersion(payload.version, false)
    }

    function onVisibility(): void {
      // Al volver a la pestaña, chequear ya (sin esperar al próximo tick).
      // Al ocultar, soltar el lock para que otra visible lo tome sin TTL.
      if (document.visibilityState === "visible") {
        void check()
      } else {
        releaseLeadership()
      }
    }

    void check()
    timer.current = setInterval(() => void check(), intervalMs)
    channel?.addEventListener("message", onBroadcast)
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      stopped = true
      if (timer.current) clearInterval(timer.current)
      if (refreshTimer.current) clearTimeout(refreshTimer.current)
      document.removeEventListener("visibilitychange", onVisibility)
      channel?.removeEventListener("message", onBroadcast)
      channel?.close()
      releaseLeadership()
    }
  }, [router, intervalMs])

  return null
}
