"use client"

/**
 * Realtime de /guardias sobre Soketi (protocolo Pusher) en la VPS.
 *
 * Estado server-authoritative (migration 067): cada mutación viaja por
 * `applyGuardiasBoardOpAction` (CAS) y el servidor publica `board-state`
 * (revisión + payload autoritativo) por este canal; el hook solo parsea ese
 * evento y lo delega al tablero, que adopta el estado. El polling de revisión
 * (ver guardias-board) queda como fallback. No hay ops P2P: el socket solo
 * transporta el push del servidor + cursores (sin `client-op` / `client-saved`
 * / `client-dragging`, eliminados junto con el espejo de arrastre remoto).
 *
 * Alcance estricto por ruta: solo conecta montado en /guardias. Al desmontar
 * (cambio de vista) desconecta Pusher (unsubscribe + disconnect + dispose de
 * cursors + clear de timers); `visibilitychange` oculta suspende y visible
 * reconecta; `pagehide`/`beforeunload` desconectan. Sin singletons globales.
 *
 * Sala única `presence-guardias-general`: todos los supervisores comparten el
 * mismo canal (la vista es agregada; no hay fragmentación por célula).
 *
 * La configuración se resuelve EN RUNTIME vía /api/guardias/realtime-config
 * (envs server-side, nada horneado en el build). Sin envs de Soketi el tablero
 * sigue funcionando (modo básico): el polling mantiene la sincronización.
 *
 * Cursores: el envío sigue con throttle 50ms, pero el render suaviza con
 * rAF + easing (la spline de `PerfectCursor` interpola entre muestras y un
 * intervalo local extrapola el último vector en gaps >150ms; tras 4s sin señal
 * el cursor hace fade-out). Los intervalos son solo de render local.
 */
import { useCallback, useEffect, useRef, useState } from "react"
import { usePathname } from "next/navigation"
import Pusher, { type Channel } from "pusher-js"
import { PerfectCursor } from "perfect-cursors"
import throttle from "lodash.throttle"

import { GUARDIAS_BOARD_EVENT, GUARDIAS_CHANNEL } from "@/lib/realtime/channels"

export type RealtimeStatus = "live" | "basic" | "connecting" | "disconnected"

export type RemoteMember = { id: string; name: string }

export type RemoteCursorState = {
  xPct: number
  yPct: number
  name?: string
  /** ms epoch de la última muestra de red (para extrapolación y fade). */
  updatedAt: number
  /** En fade-out tras 4s sin señal; el hook lo remueve ~400ms después. */
  fading: boolean
}

/** Paleta del cursor: misma identidad por hash, tonos fuertes para que la
 *  flecha se vea sobre el tablero claro. */
const REALTIME_CURSOR_ACCENTS = [
  "#1d4ed8",
  "#b91c1c",
  "#047857",
  "#b45309",
  "#6d28d9",
  "#0f766e",
]

/** Color fuerte del cursor, determinista por usuario. */
export function realtimeCursorColorForId(id: string): string {
  let hash = 0
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0
  return REALTIME_CURSOR_ACCENTS[hash % REALTIME_CURSOR_ACCENTS.length]
}

/** "sofia.lobello@dominio" → "Sofia Lobello". En vivo nunca se muestran
 *  emails crudos: todo nombre de presencia/cursor pasa por acá. */
export function realtimeDisplayName(raw: string | undefined | null): string {
  if (!raw) return "Otro supervisor"
  const local = raw.split("@")[0]?.trim() ?? ""
  if (!local) return "Otro supervisor"
  const pretty = local
    .replace(/[._-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ")
  return pretty || "Otro supervisor"
}

type GuardiasRealtimeOptions = {
  /**
   * Deprecado: sala única `presence-guardias-general` para todos.
   * Se conserva opcional por compatibilidad y se ignora.
   */
  channelSlug?: string
  currentUserId: string
  currentUserName: string
  /** Elemento contenedor del tablero para coordenadas en %. */
  containerRef: React.RefObject<HTMLElement | null>
  /**
   * Estado autoritativo empujado por el SERVIDOR (`board-state`). El hook solo
   * valida la forma y delega; la adopción (guard monótono de revisión) la
   * decide el tablero. Se guarda en un ref: cambiar el binding no re-suscribe.
   */
  onBoardState?: (data: { revision: number; payload: unknown }) => void
}

type CursorEntry = { cursor: PerfectCursor }

type RealtimeConfig = {
  enabled: boolean
  key?: string
  host?: string
  port?: number
  secure?: boolean
}

/** Lo que pusher-js entrega en `pusher:subscription_succeeded`: una
 *  instancia de Members (`.each` + hash `.members`), NO un Map. */
type PresenceMembers = {
  each?: (callback: (member: { id: string; info?: { name?: string } }) => void) => void
  members?: Record<string, { name?: string } | undefined>
}

/** Sala única del tablero agregado (fuente única: lib/realtime/channels). */
export { GUARDIAS_CHANNEL }
/**
 * Canal viejo (`guaridas`) — compat una versión: el auth lo sigue firmando
 * para no romper tabs vivos durante el deploy. El hook solo se suscribe al
 * nuevo; tras una versión se elimina este alias.
 */
export const LEGACY_GUARIDAS_CHANNEL = "presence-guaridas-general"
/** @deprecated Usar GUARDIAS_CHANNEL. */
export const GUARIDAS_CHANNEL = GUARDIAS_CHANNEL

const CURSOR_THROTTLE_MS = 50
/** Sin muestras de red en este lapso el cursor ajeno se extrapola (no se congela). */
const CURSOR_EXTRAPOLATE_AFTER_MS = 150
/** Sin muestras en este lapso el cursor ajeno entra en fade-out (no corte seco). */
const CURSOR_FADE_AFTER_MS = 4000
/** Tras el fade se remueve del mapa (debe superar la transición CSS de 300ms). */
const CURSOR_REMOVE_AFTER_MS = 4400
/** Velocidad máxima de extrapolación (%/ms): evita saltos con datos ruidosos. */
const CURSOR_MAX_SPEED_PCT_PER_MS = 0.6

export function useGuardiasRealtime(options: GuardiasRealtimeOptions) {
  const { currentUserId, currentUserName, containerRef } = options
  const pathname = usePathname()
  const isGuardiasRoute = pathname === "/guardias" || pathname?.startsWith("/guardias/") === true
  const [status, setStatus] = useState<RealtimeStatus>("connecting")
  const [statusDetail, setStatusDetail] = useState<string | null>(null)
  const [members, setMembers] = useState<RemoteMember[]>([])
  const [remoteCursors, setRemoteCursors] = useState<Map<string, RemoteCursorState>>(new Map())
  const [config, setConfig] = useState<RealtimeConfig | null>(null)
  /** 403 de realtime-config: sin permiso, explícito (no básico silencioso). */
  const [forbidden, setForbidden] = useState(false)
  /** Bump manual para reintentar (re-fetch de config + reconexión). */
  const [attempt, setAttempt] = useState(0)
  /** Suspendido por pestaña oculta: impide reconectar hasta volver a visible. */
  const [suspended, setSuspended] = useState(false)

  const cursorsRef = useRef<Map<string, CursorEntry>>(new Map())
  /** Última muestra de red por cursor: punto + timestamp + velocidad (%/ms)
   *  para extrapolar en gaps sin tocar la red. */
  const netMetaRef = useRef<Map<string, { x: number; y: number; t: number; vx: number; vy: number }>>(
    new Map(),
  )
  const channelRef = useRef<Channel | null>(null)
  const pusherRef = useRef<Pusher | null>(null)
  const configRef = useRef<RealtimeConfig | null>(null)
  const configForceRef = useRef(false)
  const userRef = useRef({ id: currentUserId, name: currentUserName })
  const [containerSize, setContainerSize] = useState({ width: 1, height: 1 })

  useEffect(() => {
    userRef.current = { id: currentUserId, name: currentUserName }
  }, [currentUserId, currentUserName])

  /** Callback `board-state` en ref (latest-callback): re-bindear no re-suscribe. */
  const onBoardStateRef = useRef<GuardiasRealtimeOptions["onBoardState"]>(
    options.onBoardState,
  )
  useEffect(() => {
    onBoardStateRef.current = options.onBoardState
  }, [options.onBoardState])

  // Config de Soketi resuelta en runtime (envs server-side). Sin auto-retry:
  // el reintento es manual vía retry() (cero tráfico en loop).
  useEffect(() => {
    if (!isGuardiasRoute || suspended) {
      return
    }
    const cached = configRef.current
    if (!configForceRef.current && cached?.enabled && cached.key && cached.host) {
      return
    }
    configForceRef.current = false
    let cancelled = false
    const applyConfig = (next: RealtimeConfig) => {
      configRef.current = next
      setConfig(next)
    }
    fetch("/api/guardias/realtime-config")
      .then((response) => {
        if (cancelled) return null
        if (response.status === 403) {
          applyConfig({ enabled: false })
          setForbidden(true)
          setStatus("disconnected")
          setStatusDetail("Sin permiso para el canal en vivo")
          return null
        }
        if (!response.ok) {
          applyConfig({ enabled: false })
          return null
        }
        return response.json() as Promise<RealtimeConfig>
      })
      .then((payload) => {
        if (cancelled || !payload) return
        applyConfig(payload.enabled ? payload : { enabled: false })
      })
      .catch(() => {
        if (cancelled) return
        applyConfig({ enabled: false })
        setForbidden(true)
        setStatus("disconnected")
        setStatusDetail("Sin conexión con el servidor")
      })
    return () => {
      cancelled = true
    }
  }, [attempt, isGuardiasRoute, suspended])

  const realtimeReady = Boolean(config?.enabled && config.key && config.host)

  // Medición del contenedor (los cursors viajan en %, se renderizan en px).
  useEffect(() => {
    const element = containerRef.current
    if (!element) return
    const observer = new ResizeObserver(() => {
      setContainerSize({ width: element.offsetWidth || 1, height: element.offsetHeight || 1 })
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [containerRef])

  // Sin config de Soketi: estado "basic" derivado (sin WS, sin loop).
  // 403 o fallo de red/auth: "disconnected" explícito.
  // Fuera de /guardias: "basic" neutro (cero WS por construcción).
  const effectiveStatus: RealtimeStatus = !isGuardiasRoute
    ? "basic"
    : !config
      ? "connecting"
      : forbidden
        ? "disconnected"
        : !realtimeReady
          ? "basic"
          : status

  /** Reintento manual: re-fetch de config + reconexión al canal. */
  const retry = useCallback(() => {
    configForceRef.current = true
    setSuspended(false)
    setStatus("connecting")
    setStatusDetail(null)
    setForbidden(false)
    setAttempt((value) => value + 1)
  }, [])

  useEffect(() => {
    // Solo en /guardias y con pestaña visible: fuera de la ruta o suspendido
    // no se crea ninguna conexión (cero WS fuera de la vista).
    if (!isGuardiasRoute || suspended || !realtimeReady || !config?.key || !config.host) {
      return
    }

    const pusher = new Pusher(config.key, {
      cluster: "mt1", // irrelevante con wsHost propio, pero el SDK lo pide
      wsHost: config.host,
      wsPort: config.port ?? 443,
      wssPort: config.port ?? 443,
      forceTLS: config.secure !== false,
      enabledTransports: ["ws", "wss"],
      authEndpoint: "/api/guardias/realtime-auth",
    })
    pusherRef.current = pusher

    const markLive = () => {
      setStatus("live")
      setStatusDetail(null)
    }
    const markDisconnected = (detail: string) => {
      setStatus("disconnected")
      setStatusDetail(detail)
    }

    pusher.connection.bind("connected", () => setStatus("connecting"))
    pusher.connection.bind("disconnected", () =>
      markDisconnected("Conexión con la VPS perdida"),
    )
    pusher.connection.bind("unavailable", () =>
      markDisconnected("Servidor en vivo no disponible"),
    )
    pusher.connection.bind("failed", () =>
      markDisconnected("No se pudo conectar con la VPS"),
    )
    pusher.connection.bind("error", () =>
      markDisconnected("Error de conexión con la VPS"),
    )

    const channel = pusher.subscribe(GUARDIAS_CHANNEL)
    channelRef.current = channel

    // Estado autoritativo empujado por el SERVIDOR tras cada mutación de CAS.
    // Seguridad: en Pusher/Soketi un browser solo puede emitir eventos con
    // prefijo `client-`, así que `board-state` (sin prefijo) es server-only y
    // un cliente NO puede forjarlo. Cualquier `client-board-state` que llegara
    // no está bindeado y se ignora por construcción.
    channel.bind(GUARDIAS_BOARD_EVENT, (data: unknown) => {
      // Parseo defensivo: jamás lanza con datos malformados.
      if (!data || typeof data !== "object") return
      const candidate = data as { revision?: unknown; payload?: unknown }
      const revision = candidate.revision
      if (typeof revision !== "number" || !Number.isFinite(revision)) return
      if (!candidate.payload || typeof candidate.payload !== "object") return
      onBoardStateRef.current?.({ revision, payload: candidate.payload })
    })

    const collectMembers = (data: PresenceMembers | null | undefined): RemoteMember[] => {
      const list: RemoteMember[] = []
      const selfId = userRef.current.id
      const push = (id: string, name?: string) => {
        if (id === selfId) return
        if (list.some((member) => member.id === id)) return
        list.push({ id: String(id), name: realtimeDisplayName(name) })
      }
      if (!data) return list
      if (typeof data.each === "function") {
        try {
          data.each((member) => push(member.id, member.info?.name))
        } catch {
          // hash de respaldo abajo
        }
      }
      if (list.length === 0 && data.members && typeof data.members === "object") {
        for (const [id, info] of Object.entries(data.members)) {
          push(id, info?.name)
        }
      }
      return list
    }

    channel.bind("pusher:subscription_succeeded", (data: PresenceMembers) => {
      markLive()
      setMembers(collectMembers(data))
    })
    channel.bind("pusher:member_added", (member: { id: string; info?: { name?: string } }) => {
      if (!member || member.id === userRef.current.id) return
      setMembers((current) => [
        ...current.filter((m) => m.id !== member.id),
        { id: member.id, name: realtimeDisplayName(member.info?.name) },
      ])
    })
    channel.bind("pusher:member_removed", (member: { id: string }) => {
      if (!member) return
      setMembers((current) => current.filter((m) => m.id !== member.id))
      netMetaRef.current.delete(member.id)
      const entry = cursorsRef.current.get(member.id)
      if (entry) {
        entry.cursor.dispose()
        cursorsRef.current.delete(member.id)
        setRemoteCursors((current) => {
          const next = new Map(current)
          next.delete(member.id)
          return next
        })
      }
    })

    // Fallos de suscripción/auth visibles (nunca básicos silenciosos).
    channel.bind("pusher:subscription_error", (data: { type?: string; error?: string }) => {
      console.error("[realtime] subscription_error", data)
      const detail =
        typeof data?.error === "string" && data.error
          ? data.error
          : "No se pudo unir a la sala en vivo"
      markDisconnected(detail)
    })
    channel.bind("pusher:subscription_failed", () => {
      console.error("[realtime] subscription_failed")
      markDisconnected("Suscripción al canal en vivo rechazada")
    })
    channel.bind("auth_failed", () => {
      console.error("[realtime] auth_failed")
      markDisconnected("Autenticación del canal en vivo rechazada")
    })

    // Cursor remoto: el remitente manda {xPct, yPct, id, name}.
    channel.bind("client-cursor", (data: { xPct: number; yPct: number; id: string; name: string }) => {
      if (!data || data.id === userRef.current.id) return
      const xPct = Number(data.xPct)
      const yPct = Number(data.yPct)
      if (!Number.isFinite(xPct) || !Number.isFinite(yPct)) return
      const now = Date.now()
      const displayName = realtimeDisplayName(data.name)
      const prev = netMetaRef.current.get(data.id)
      let vx = 0
      let vy = 0
      if (prev) {
        const dt = Math.max(1, now - prev.t)
        const rawVx = (xPct - prev.x) / dt
        const rawVy = (yPct - prev.y) / dt
        const speed = Math.hypot(rawVx, rawVy)
        const scale = speed > CURSOR_MAX_SPEED_PCT_PER_MS ? CURSOR_MAX_SPEED_PCT_PER_MS / speed : 1
        vx = rawVx * scale
        vy = rawVy * scale
      }
      netMetaRef.current.set(data.id, { x: xPct, y: yPct, t: now, vx, vy })
      let entry = cursorsRef.current.get(data.id)
      if (!entry) {
        const cursor = new PerfectCursor((position: number[]) => {
          setRemoteCursors((current) => {
            const previous = current.get(data.id)
            const next = new Map(current)
            next.set(data.id, {
              xPct: position[0],
              yPct: position[1],
              name: displayName,
              updatedAt: previous?.updatedAt ?? now,
              fading: previous?.fading ?? false,
            })
            return next
          })
        })
        entry = { cursor }
        cursorsRef.current.set(data.id, entry)
        setRemoteCursors((current) => {
          if (current.has(data.id)) return current
          const next = new Map(current)
          next.set(data.id, { xPct, yPct, name: displayName, updatedAt: now, fading: false })
          return next
        })
      } else {
        setRemoteCursors((current) => {
          const previous = current.get(data.id)
          if (!previous) return current
          if (previous.updatedAt >= now && previous.fading === false) return current
          const next = new Map(current)
          next.set(data.id, { ...previous, name: displayName, updatedAt: now, fading: false })
          return next
        })
      }
      entry.cursor.addPoint([xPct, yPct])
    })

    const cursors = cursorsRef.current
    const netMeta = netMetaRef.current
    return () => {
      // Desmontaje / cambio de vista: desconexión total.
      channel.unbind(GUARDIAS_BOARD_EVENT)
      channel.unbind_all()
      try {
        pusher.unsubscribe(GUARDIAS_CHANNEL)
      } catch {
        // Ya desuscripto: no-op.
      }
      for (const entry of cursors.values()) entry.cursor.dispose()
      cursors.clear()
      netMeta.clear()
      setRemoteCursors(new Map())
      pusher.disconnect()
      pusherRef.current = null
      channelRef.current = null
    }
  }, [realtimeReady, attempt, config, isGuardiasRoute, suspended])

  /** Emite el cursor local (llamar en onMouseMove del tablero). Throttle
      estable: se arma en efecto sobre un ref, sin tocar refs en render. */
  const emitCursorRef = useRef<(xPct: number, yPct: number) => void>(() => {})
  useEffect(() => {
    const send = (xPct: number, yPct: number) => {
      try {
        channelRef.current?.trigger("client-cursor", {
          xPct,
          yPct,
          id: userRef.current.id,
          name: userRef.current.name,
        })
      } catch {
        // Soketi sin client events: se descarta en silencio.
      }
    }
    const throttled = throttle(send, CURSOR_THROTTLE_MS)
    emitCursorRef.current = throttled
    return () => {
      throttled.cancel()
      emitCursorRef.current = () => {}
    }
  }, [])

  // Suavizado independiente de latencia (solo render local, cero red).
  useEffect(() => {
    if (!isGuardiasRoute || suspended || !realtimeReady) return
    const timer = setInterval(() => {
      const now = Date.now()
      for (const [id, meta] of netMetaRef.current.entries()) {
        const gap = now - meta.t
        if (gap > CURSOR_EXTRAPOLATE_AFTER_MS && gap < CURSOR_FADE_AFTER_MS) {
          const entry = cursorsRef.current.get(id)
          if (!entry || entry.cursor.queue.length >= 3) continue
          const speed = Math.hypot(meta.vx, meta.vy)
          if (speed < 0.0005) continue
          const ahead = Math.min(gap, 350)
          const px = Math.max(-5, Math.min(105, meta.x + meta.vx * ahead))
          const py = Math.max(-5, Math.min(105, meta.y + meta.vy * ahead))
          entry.cursor.addPoint([px, py])
        }
      }
      setRemoteCursors((current) => {
        let next: Map<string, RemoteCursorState> | null = null
        for (const [id, cursor] of current) {
          const lastT = netMetaRef.current.get(id)?.t ?? cursor.updatedAt
          const gap = now - lastT
          if (gap >= CURSOR_REMOVE_AFTER_MS && cursor.fading) {
            if (!next) next = new Map(current)
            next.delete(id)
            const entry = cursorsRef.current.get(id)
            if (entry) {
              entry.cursor.dispose()
              cursorsRef.current.delete(id)
            }
            netMetaRef.current.delete(id)
          } else if (gap >= CURSOR_FADE_AFTER_MS && !cursor.fading) {
            if (!next) next = new Map(current)
            next.set(id, { ...cursor, fading: true })
          }
        }
        return next ?? current
      })
    }, 120)
    return () => clearInterval(timer)
  }, [realtimeReady, isGuardiasRoute, suspended])

  // Alcance por visibilidad: oculta → disconnect inmediato + suspende;
  // visible + en /guardias → reconecta. pagehide/beforeunload → disconnect.
  useEffect(() => {
    if (!isGuardiasRoute) return
    const disconnectNow = () => {
      const pusher = pusherRef.current
      if (pusher) {
        try {
          channelRef.current?.unbind(GUARDIAS_BOARD_EVENT)
        } catch {
          // Canal ya liberado: no-op.
        }
        try {
          pusher.unsubscribe(GUARDIAS_CHANNEL)
        } catch {
          // Ya desuscripto: no-op.
        }
        try {
          pusher.disconnect()
        } catch {
          // Desconectado a medias: no-op.
        }
      }
      pusherRef.current = null
      channelRef.current = null
    }
    const onVisibilityChange = () => {
      if (document.hidden) {
        disconnectNow()
        setSuspended(true)
        setStatus("disconnected")
        setStatusDetail("Pestaña oculta — en vivo pausado")
      } else {
        setSuspended(false)
        setStatus("connecting")
        setStatusDetail(null)
        setAttempt((value) => value + 1)
      }
    }
    const onUnload = () => {
      disconnectNow()
    }
    document.addEventListener("visibilitychange", onVisibilityChange)
    window.addEventListener("pagehide", onUnload)
    window.addEventListener("beforeunload", onUnload)
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange)
      window.removeEventListener("pagehide", onUnload)
      window.removeEventListener("beforeunload", onUnload)
    }
  }, [isGuardiasRoute])

  function handleMouseMove(event: React.MouseEvent<HTMLElement>) {
    if (effectiveStatus !== "live") return
    const element = containerRef.current
    if (!element) return
    const rect = element.getBoundingClientRect()
    const xPct = ((event.clientX - rect.left) / rect.width) * 100
    const yPct = ((event.clientY - rect.top) / rect.height) * 100
    emitCursorRef.current(Number(xPct.toFixed(2)), Number(yPct.toFixed(2)))
  }

  return {
    status: effectiveStatus,
    statusDetail,
    members,
    remoteCursors,
    containerSize,
    handleMouseMove,
    retry,
  }
}
