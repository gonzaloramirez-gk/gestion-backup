"use client"

/**
 * Auto-refresh vivo: consulta /api/sync-status cada `intervalMs`
 * (default 300s — el worker emite cambios cada 5 min como máximo, así que
 * chequear más seguido solo suma invocations/rows read sin frescura visible)
 * pero SOLO con la pestaña visible y SOLO desde la pestaña líder (leader-election
 * por localStorage + BroadcastChannel, mismo patrón que notifications-bell;
 * sin storage/channel se degrada a polling por pestaña). Cuando la versión
 * combinada de datos cambia (sync de planillas O entregas Supabase del
 * worker de la VPS), hace router.refresh() con jitter aleatorio 0-30s para
 * no re-SSR force-dynamic en simultáneo desde varias tabs. Si no cambió,
 * no hace nada.
 *
 * El dueño pidió bajar el costo de rows read de Turso: el render SSR pesado
 * es lo caro, no el chequeo de versión. Por eso acá el refresh está
 * THROTTLEADO (mínimo 60s entre router.refresh, con coalescing) y el poll
 * tiene backoff suave por inactividad y por error.
 *
 * - Sin spam: silencioso, sin toasts, sin UI (renderiza null).
 * - Sin gasto en background: con la pestaña oculta no fetchea NI re-renderiza;
 *   al volver a visible chequea de inmediato (listener de visibilitychange) y
 *   aplica, coalescido en un solo re-SSR, el cambio de versión que haya
 *   llegado mientras estaba oculta.
 * - Sin doble poll: el líder renueva el lock por heartbeat (solo localStorage,
 *   cero red) mientras sigue vivo, así el TTL nunca expira bajo sus pies y
 *   ninguna seguidora roba el liderazgo; un líder muerto se detecta en ≤ TTL.
 * - Backoff de inactividad: sin interacción el intervalo se duplica hasta el
 *   techo (la pestaña visible pero idle no necesita frescura); al interactuar
 *   vuelve a la cadencia base.
 * - Backoff de error: si /api/sync-status falla, el intervalo se duplica por
 *   fallo consecutivo hasta el techo (no se martilla un endpoint caído).
 * - No borra input del usuario: router.refresh() re-renderiza los server
 *   components preservando el estado de los client components — los forms
 *   con estado local (búsqueda, filtros, inputs) sobreviven al refresh.
 */
import { useRouter } from "next/navigation"
import { useEffect, useRef } from "react"
import { LIVE_SYNC_STATUS_EVENT, type LiveSyncStatusDetail } from "@/components/feature/live-sync-status"

type SyncStatus = { lastSyncedAt: string | null; dataVersion?: string | null; taskSyncs?: LiveSyncStatusDetail["taskSyncs"] }

/**
 * Cadencia base del poll de versión. El worker emite cambios cada 5 min como
 * máximo: chequear más seguido suma rows read sin frescura visible.
 */
const POLL_INTERVAL_MS = 300_000
/**
 * Techo del backoff por inactividad (15 min). Con la pestaña visible pero sin
 * interacción el intervalo se duplica por tick hasta acá.
 */
const IDLE_POLL_CEILING_MS = 900_000
/**
 * Techo del backoff por error (30 min). Un endpoint caído no se reintenta a
 * cada tick: el intervalo se duplica por fallo consecutivo hasta acá.
 */
const ERROR_POLL_CEILING_MS = 1_800_000
/**
 * Mínimo entre router.refresh(). Cada refresh re-renderiza la ruta completa
 * (force-dynamic), y / y /seguimiento son pesadas. El worker sincroniza cada
 * 5 min, pero no hace falta repintar la página entera con esa cadencia: 10 min
 * mantiene la vista razonablemente fresca y recorta a la mitad los re-SSR
 * disparados por SyncWatcher.
 */
const REFRESH_MIN_GAP_MS = 600_000
/** Jitter del refresh para no re-SSR en simultáneo desde varias tabs. */
const REFRESH_JITTER_MAX_MS = 30_000
/** Lock de leader-election: una sola pestaña fetchea por navegador. */
const LEADER_KEY = "tracker:sync-watcher-leader"
/** Fan-out de la versión del líder hacia las pestañas seguidoras. */
const POLL_CHANNEL = "tracker:sync-watcher"
/**
 * Heartbeat del lock: solo escribe localStorage (cero red, cero rows read).
 * Mantiene vivo al líder aunque su poll haya backoffeado, de modo que el TTL
 * nunca expire mientras la pestaña siga viva; si muere, otra pestaña toma el
 * lock en ≤ TTL sin ventana de doble poll.
 */
const LEADER_HEARTBEAT_MS = 60_000
const LEADER_TTL_MS = 150_000
/** Eventos que marcan actividad real del usuario (no mousemove: demasiado ruido). */
const INTERACTION_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart"] as const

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

    // Estado del scheduler (variables locales al efecto: cada montaje arranca limpio).
    let pollTimer: ReturnType<typeof setTimeout> | null = null
    let refreshTimer: ReturnType<typeof setTimeout> | null = null
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null
    /** Multiplicador de inactividad: 1 en actividad, sube mientras no hay interacción. */
    let idleMultiplier = 1
    /** Fallos de fetch consecutivos (para el backoff de error). */
    let consecutiveErrors = 0
    /** ms epoch del último router.refresh() efectivo (throttle del refresh). */
    let lastRefreshAt = 0
    /** ms epoch de la última interacción del usuario. */
    let lastInteractionAt = Date.now()

    function serverSeen(data: SyncStatus): Seen {
      if (data.dataVersion != null) return { scheme: "version", value: data.dataVersion }
      return { scheme: "legacy", value: data.lastSyncedAt }
    }

    function readLock(): { owner: string; expires: number } | null {
      if (!storageOK) return null
      try {
        const existing = localStorage.getItem(LEADER_KEY)
        if (!existing) return null
        const separator = existing.lastIndexOf(":")
        const owner = existing.slice(0, separator)
        const expires = Number(existing.slice(separator + 1))
        if (!Number.isFinite(expires)) return null
        return { owner, expires }
      } catch {
        return null
      }
    }

    function claimLeadership(): boolean {
      if (!storageOK) return true
      const now = Date.now()
      const lock = readLock()
      if (lock && lock.owner !== tabId && lock.expires > now) return false
      try {
        localStorage.setItem(LEADER_KEY, `${tabId}:${now + LEADER_TTL_MS}`)
        return true
      } catch {
        return true
      }
    }

    function isLeader(): boolean {
      const lock = readLock()
      return lock !== null && lock.owner === tabId && lock.expires > Date.now()
    }

    /** Renueva el TTL SOLO si ya somos líderes: nunca roba el lock por heartbeat. */
    function renewLeadership(): void {
      if (!isLeader()) return
      try {
        localStorage.setItem(LEADER_KEY, `${tabId}:${Date.now() + LEADER_TTL_MS}`)
      } catch {
        // Fallo efímero de storage: el lock expira solo por TTL.
      }
    }

    function releaseLeadership(): void {
      if (!storageOK) return
      try {
        const lock = readLock()
        if (lock && lock.owner === tabId) localStorage.removeItem(LEADER_KEY)
      } catch {
        // Fallo efímero de storage: el lock expira solo por TTL.
      }
    }

    /** Cambio de versión detectado con la pestaña oculta: se refresca al volver. */
    let pendingHiddenRefresh = false

    /**
     * Throttle del refresh: mínimo REFRESH_MIN_GAP_MS entre re-SSR + jitter,
     * con coalescing (mientras hay un refresh pendiente, los cambios que sigan
     * llegan en el mismo render). Con la pestaña oculta NO se re-renderiza:
     * sería trabajo invisible y lo más caro del sistema (SSR force-dynamic).
     * El cambio queda anotado y se dispara una sola vez al volver a visible.
     */
    function scheduleRefresh(): void {
      if (stopped || refreshTimer) return
      if (document.visibilityState !== "visible") {
        pendingHiddenRefresh = true
        return
      }
      const wait =
        Math.max(REFRESH_MIN_GAP_MS - (Date.now() - lastRefreshAt), 0) +
        Math.random() * REFRESH_JITTER_MAX_MS
      refreshTimer = setTimeout(() => {
        refreshTimer = null
        // Si se ocultó mientras esperaba, diferir (coalescido) a la vuelta.
        if (document.visibilityState !== "visible") {
          pendingHiddenRefresh = true
          return
        }
        lastRefreshAt = Date.now()
        if (!stopped) router.refresh()
      }, wait)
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

    /** @returns true si el fetch fue exitoso (para el backoff de error). */
    async function fetchAndApply(): Promise<boolean> {
      try {
        const res = await fetch("/api/sync-status", { cache: "no-store" })
        if (!res.ok) return false
        const data: SyncStatus = await res.json()
        if (stopped) return true
        if (data.taskSyncs) {
          window.dispatchEvent(
            new CustomEvent<LiveSyncStatusDetail>(LIVE_SYNC_STATUS_EVENT, {
              detail: { taskSyncs: data.taskSyncs },
            }),
          )
        }
        applyVersion(serverSeen(data), true)
        return true
      } catch {
        // Red caída o error transitorio: el backoff de error espacia el retry.
        return false
      }
    }

    async function check(): Promise<void> {
      // Solo pestaña visible: en background no se fetchea nada.
      if (document.visibilityState !== "visible") return
      if (dedupe && !claimLeadership()) return
      const ok = await fetchAndApply()
      consecutiveErrors = ok ? 0 : consecutiveErrors + 1
    }

    /** Delay del próximo tick: base × inactividad × error, ambos con techo. */
    function computeDelay(): number {
      const idle = Date.now() - lastInteractionAt >= intervalMs
      if (idle) {
        const maxMultiplier = Math.max(1, Math.floor(IDLE_POLL_CEILING_MS / intervalMs))
        idleMultiplier = Math.min(idleMultiplier * 2, maxMultiplier)
      }
      let delay = intervalMs * idleMultiplier
      if (consecutiveErrors > 0) {
        delay = Math.min(delay * 2 ** Math.min(consecutiveErrors, 5), ERROR_POLL_CEILING_MS)
      }
      return delay
    }

    function scheduleNext(): void {
      if (stopped) return
      // Una sola cadena de timers: reprogramar nunca deja un timer huérfano
      // (p. ej. el check de montaje resolviendo después de un visibilitycheck).
      if (pollTimer) {
        clearTimeout(pollTimer)
        pollTimer = null
      }
      pollTimer = setTimeout(() => {
        pollTimer = null
        void check().finally(() => scheduleNext())
      }, computeDelay())
    }

    function onInteraction(): void {
      const wasBackedOff = idleMultiplier > 1
      lastInteractionAt = Date.now()
      idleMultiplier = 1
      // Si veníamos backoffeados, reencauzar el próximo tick a la cadencia
      // base (sin fetch inmediato: un cambio de versión igual dispara refresh).
      if (wasBackedOff) scheduleNext()
    }

    function heartbeatLock(): void {
      if (stopped || !storageOK) return
      // Oculto no pollea ni sostiene el lock: otra pestaña visible lo toma.
      if (document.visibilityState !== "visible") return
      renewLeadership()
    }

    function onBroadcast(event: MessageEvent<SyncBroadcast>): void {
      const payload = event.data
      if (stopped || !payload || payload.tabId === tabId) return
      if (!payload.version || typeof payload.version.value === "undefined") return
      applyVersion(payload.version, false)
    }

    function onVisibility(): void {
      if (document.visibilityState === "visible") {
        // Volver a la pestaña es actividad: se resetea el backoff de inactividad.
        lastInteractionAt = Date.now()
        idleMultiplier = 1
        // Chequear ya (sin esperar al próximo tick) y reencauzar el timer.
        void check()
        scheduleNext()
        // Un cambio de versión llegado con la pestaña oculta se aplica ahora,
        // coalescido en un solo re-SSR.
        if (pendingHiddenRefresh) {
          pendingHiddenRefresh = false
          scheduleRefresh()
        }
      } else {
        // Al ocultar: soltar el lock (para que otra visible lo tome sin TTL)
        // y frenar el tick (despierta al volver a visible).
        releaseLeadership()
        if (pollTimer) {
          clearTimeout(pollTimer)
          pollTimer = null
        }
      }
    }

    channel?.addEventListener("message", onBroadcast)
    document.addEventListener("visibilitychange", onVisibility)
    for (const eventName of INTERACTION_EVENTS) {
      window.addEventListener(eventName, onInteraction, { passive: true })
    }
    if (storageOK) heartbeatTimer = setInterval(heartbeatLock, LEADER_HEARTBEAT_MS)
    void check().finally(() => scheduleNext())

    return () => {
      stopped = true
      if (pollTimer) clearTimeout(pollTimer)
      if (refreshTimer) clearTimeout(refreshTimer)
      if (heartbeatTimer) clearInterval(heartbeatTimer)
      document.removeEventListener("visibilitychange", onVisibility)
      for (const eventName of INTERACTION_EVENTS) {
        window.removeEventListener(eventName, onInteraction)
      }
      channel?.removeEventListener("message", onBroadcast)
      channel?.close()
      releaseLeadership()
    }
  }, [router, intervalMs])

  return null
}
