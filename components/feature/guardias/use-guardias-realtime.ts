"use client"

/**
 * Realtime de /guardias sobre Soketi (protocolo Pusher) en la VPS.
 *
 * Alcance estricto por ruta: solo conecta montado en /guardias. Al desmontar
 * (cambio de vista) desconecta Pusher (unsubscribe + disconnect + dispose de
 * cursors + clear de timers); `visibilitychange` oculta suspende y visible
 * reconecta; `pagehide`/`beforeunload` desconectan. Sin singletons globales:
 * la instancia vive en un ref del hook y no sobrevive a la navegación.
 * Fuera de /guardias hay cero conexiones WS y cero polling (los intervalos
 * son solo de render local y también se apagan fuera de la ruta).
 *
 * Sala única `presence-guardias-general`: todos los supervisores comparten
 * el mismo canal (la vista es agregada; no hay fragmentación por célula).
 *
 * La configuración se resuelve EN RUNTIME vía /api/guardias/realtime-config
 * (envs server-side, nada horneado en el build). A Vercel solo viaja la
 * carga inicial (RSC), `realtime-config` + `realtime-auth` y
 * `saveGuardiasAction`: cero polling, cero refetch automático. El tráfico
 * vivo (cursors, ops) va directo del browser a la VPS por WebSocket.
 *
 * Estado global convergente por ops: cada edición local (drop/unassign/
 * reorder/toggle de guardia) se broadcastea como `client-op` granular
 * (`set-cell {cellId, personKey|null, v}` o
 * `toggle-onduty {personKey, day, on, v}`) con `v = {lamport, actor}`.
 * Cada cliente aplica la op por el mismo camino LWW (incluido el emisor,
 * que aplica optimista y luego ignora su eco por firma): sin colas de
 * pendientes, sin banners de divergencia. El conflicto en la misma celda
 * es last-writer-wins por versión.
 *
 *  Cursores: el envío sigue con throttle 50ms, pero el render suaviza con
 *  rAF + easing (la spline de `PerfectCursor` interpola entre muestras y un
 *  intervalo local extrapola el último vector en gaps >150ms para que el
 *  cursor ajeno no se congele con latencia alta; tras 4s sin señal el cursor
 *  hace fade-out en vez de cortarse en seco). Los intervalos son solo de
 *  render local: cero polling de red, cero tráfico extra.
 *
 *  Arrastre ajeno: `client-dragging` lleva detalle throttled (~80ms) con
 *  `{personId, personName, from, overId, overKind, overDate, overIndex}` para
 *  el espejo remoto (ghost + highlight de celda). Solo render en pares.
 *
 * Guardar: `saveGuardiasAction` persiste (snapshot + clear draft) y luego se
 * emite `client-saved` con la versión base Lamport; los pares adoptan la
 * versión y refrescan una sola vez. `router.refresh` solo corre tras el
 * Guardar propio o al aplicar un saved remoto, nunca en loop.
 *
 * Requiere `SOKETI_DEFAULT_APP_ENABLE_CLIENT_MESSAGES=1` en Soketi
 * (client events); sin eso los triggers se descartan en silencio.
 */
import { useCallback, useEffect, useRef, useState } from "react"
import { usePathname } from "next/navigation"
import Pusher, { type Channel } from "pusher-js"
import { PerfectCursor } from "perfect-cursors"
import throttle from "lodash.throttle"

import { parseGuardOp, type GuardOp } from "./guardias-shared"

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

/** Paleta sobria para el acento por usuario (punto de presencia/pastilla).
 *  Nada de arcoíris: la flecha del cursor es siempre slate-800 con borde
 *  blanco y la pastilla zinc-900/80; el color solo marca el punto. */
const REALTIME_ACCENTS = ["#475569", "#78716c", "#047857", "#0369a1", "#b45309", "#71717a"]

/** Color determinista por usuario: cursores vivos y presencia comparten tono. */
export function realtimeColorForId(id: string): string {
  let hash = 0
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0
  return REALTIME_ACCENTS[hash % REALTIME_ACCENTS.length]
}

/** Paleta del cursor: misma identidad por hash, pero tonos más fuertes para
 *  que la flecha se vea sobre el tablero claro (el punto de presencia sigue
 *  usando la paleta sobria). */
const REALTIME_CURSOR_ACCENTS = [
  "#1d4ed8",
  "#b91c1c",
  "#047857",
  "#b45309",
  "#6d28d9",
  "#0f766e",
]

/** Color fuerte del cursor, determinista por usuario (mismo hash que el punto). */
export function realtimeCursorColorForId(id: string): string {
  let hash = 0
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0
  return REALTIME_CURSOR_ACCENTS[hash % REALTIME_CURSOR_ACCENTS.length]
}

/** "sofia.lobello@dominio" → "Sofia Lobello". En vivo nunca se muestran
 *  emails crudos: todo nombre de presencia/cursor/arrastre pasa por acá. */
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

/** Op granular convergente (ver guardias-shared): se aplica por LWW en todos. */
export type { GuardOp } from "./guardias-shared"

/** Baseline persistido por el emisor al Guardar (mismas claves que el board:
 *  `p:personId` en sab/dom y `${fecha}|p:personId` en duty). Permite a los
 *  pares adoptar el nuevo estado SIN un `router.refresh()` (RSC completo por
 *  cliente) — la grilla ya es convergente por ops; solo faltaba el baseline. */
export type SavedBaseline = {
  sab: string[]
  dom: string[]
  duty: string[]
  quotaSab: number
  quotaDom: number
}

/** Aviso de Guardar de otro supervisor (ya persistido en Turso). */
export type SavedNotice = {
  by: string
  byName: string
  version: number
  baseline?: SavedBaseline
}

/** Otro supervisor arrastrando ahora mismo (evento liviano client-dragging).
 *  Con detalle para el espejo remoto: quién arrastra qué y sobre qué celda.
 *  Solo render en pares: nunca toca el DnD local ni genera loops (se ignora
 *  al propio actor). */
export type RemoteDragging = {
  id: string
  name: string
  /** Clave del candidato arrastrado (`p:…`), si el par la informó. */
  personId?: string | null
  /** Nombre del candidato arrastrado (para el ghost remoto). */
  personName?: string | null
  /** Origen local del par: "pool" o fecha `YYYY-MM-DD`. */
  from?: string | null
  /** Id del droppable sobre el que está (`cell:…`, `drop:…`, `slot:…`, `drop:pool`). */
  overId?: string | null
  overKind?: "cell" | "column" | "slot" | "pool" | null
  overDate?: string | null
  overIndex?: number | null
  /** ms epoch de la última señal (para limpieza). */
  updatedAt: number
}

/** Detalle local del arrastre para `broadcastDragMove` (throttle ~80ms). */
export type DragDetailPayload = {
  personId?: string | null
  personName?: string | null
  from?: string | null
  overId?: string | null
  overKind?: "cell" | "column" | "slot" | "pool" | null
  overDate?: string | null
  overIndex?: number | null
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

/** Sala única del tablero agregado. */
export const GUARDIAS_CHANNEL = "presence-guardias-general"
/**
 * Canal viejo (`guaridas`) — compat una versión: el auth lo sigue firmando
 * para no romper tabs vivos durante el deploy. El hook solo se suscribe al
 * nuevo; tras una versión se elimina este alias.
 */
export const LEGACY_GUARIDAS_CHANNEL = "presence-guaridas-general"
/** @deprecated Usar GUARDIAS_CHANNEL. */
export const GUARIDAS_CHANNEL = GUARDIAS_CHANNEL

const CURSOR_THROTTLE_MS = 50
const DRAG_THROTTLE_MS = 80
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
  // WS solo en /guardias: fuera de esa ruta el hook nunca conecta (cero WS,
  // cero polling). /guaridas redirige (308) antes de montar, así que no se
  // contempla como ruta activa.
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
  const [remoteOpsSeq, setRemoteOpsSeq] = useState(0)
  const [remoteSaved, setRemoteSaved] = useState<SavedNotice | null>(null)
  const [remoteDragging, setRemoteDragging] = useState<RemoteDragging | null>(null)
  /** Cola de ops remotas (ref + seq): nunca se pierde una ráfaga (swap = 2 ops). */

  const cursorsRef = useRef<Map<string, CursorEntry>>(new Map())
  /** Última muestra de red por cursor: punto + timestamp + velocidad (%/ms)
   *  para extrapolar en gaps sin tocar la red. */
  const netMetaRef = useRef<Map<string, { x: number; y: number; t: number; vx: number; vy: number }>>(
    new Map(),
  )
  const channelRef = useRef<Channel | null>(null)
  // Instancia viva de Pusher: ref por instancia del hook, nunca singleton
  // global — no sobrevive a la navegación (se desconecta al desmontar).
  const pusherRef = useRef<Pusher | null>(null)
  // Config de Soketi ya resuelta (host/key/port son estáticos por deploy):
  // se cachea para no volver a pegarle a Vercel en cada reconexión por
  // visibilidad. `retry()` deja `configForceRef` en true para forzar un
  // re-fetch explícito (p.ej. si cambió la env en la VPS).
  const configRef = useRef<RealtimeConfig | null>(null)
  const configForceRef = useRef(false)
  const userRef = useRef({ id: currentUserId, name: currentUserName })
  const draggingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const opsQueueRef = useRef<GuardOp[]>([])
  const [containerSize, setContainerSize] = useState({ width: 1, height: 1 })

  /** Encola ops remotas y despierta al tablero (drain atómico, sin pérdidas). */
  function enqueueRemoteOps(ops: GuardOp[]) {
    if (ops.length === 0) return
    opsQueueRef.current.push(...ops)
    setRemoteOpsSeq((value) => value + 1)
  }

  /** Drena la cola (el tablero aplica por LWW en orden de llegada). */
  function drainRemoteOps(): GuardOp[] {
    if (opsQueueRef.current.length === 0) return []
    return opsQueueRef.current.splice(0, opsQueueRef.current.length)
  }

  useEffect(() => {
    userRef.current = { id: currentUserId, name: currentUserName }
  }, [currentUserId, currentUserName])

  // Config de Soketi resuelta en runtime (envs server-side). Sin auto-retry:
  // el reintento es manual vía retry() (cero tráfico en loop).
  // Solo en /guardias: fuera de la ruta no se fetchea (cero WS, cero red).
  useEffect(() => {
    if (!isGuardiasRoute || suspended) {
      return
    }
    // Config ya resuelta y válida en esta sesión: no se re-pide al reconectar
    // por visibilidad (solo la conexión se rearma). `retry()` fuerza refresh.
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
  // ResizeObserver dispara en el primer observe — no hace falta setState síncrono.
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

  /**
   * Broadcastea una op granular convergente (`set-cell` / `toggle-onduty`).
   * Sin debounce: las ops son puntuales (drops/toggles). El emisor ya la
   * aplicó optimista por el mismo camino LWW; su eco se ignora por firma.
   */
  const broadcastOp = useCallback((op: GuardOp) => {
    try {
      channelRef.current?.trigger("client-op", op)
    } catch {
      // Soketi sin client events: se descarta en silencio.
    }
  }, [])

  /**
   * Broadcastea un lote atómico (swap / mover = 2 celdas): llega junto y se
   * aplica junto, sin ventanas donde una ráfaga pise a la otra.
   */
  const broadcastOps = useCallback((ops: GuardOp[]) => {
    if (ops.length === 0) return
    try {
      if (ops.length === 1) channelRef.current?.trigger("client-op", ops[0])
      else channelRef.current?.trigger("client-op-batch", ops)
    } catch {
      // Soketi sin client events: se descarta en silencio.
    }
  }, [])

  /**
   * Avisa si el usuario local está arrastrando (evento liviano, sin op).
   * Llamar en onDragStart/onDragEnd/onDragCancel cuando el estado es live.
   * No toca el armado: solo muestra el espejo de arrastre en los pares.
   * Al soltar cancela el detalle throttled pendiente para que el ghost
   * desaparezca de inmediato en los pares.
   */
  /**
   * Avisa si el usuario local está arrastrando (evento liviano, sin draft).
   * Llamar en onDragStart/onDragEnd/onDragCancel cuando el estado es live.
   * No toca el armado: solo muestra el espejo de arrastre en los pares.
   * Al soltar cancela el detalle throttled pendiente para que el ghost
   * desaparezca de inmediato en los pares.
   * (Función simple, no hook: lee refs estables sin romper react-hooks/immutability.)
   */
  function setDragging(isDragging: boolean) {
    if (!isDragging) dragMoveRef.current?.cancel()
    try {
      channelRef.current?.trigger("client-dragging", {
        actor: userRef.current.id,
        actorName: userRef.current.name,
        isDragging,
      })
    } catch {
      // Soketi sin client events: se descarta en silencio.
    }
  }

  /**
   * Detalle del arrastre local para el espejo remoto (throttle ~80ms con
   * trailing: el ghost sigue al cursor sin importar la latencia).
   * Llamar en onDragStart (detalle inicial) y onDragOver (celda `over`).
   * Los pares lo renderizan como ghost + highlight; se ignora al propio
   * actor y nunca interfiere con el DnD local.
   */
  function broadcastDragMove(detail: DragDetailPayload) {
    dragMoveRef.current?.(detail)
  }

  /**
   * Avisa al resto que se guardó (snapshot ya persistido en Turso).
   * Recibe la versión base Lamport del tablero para avance monotónico.
   */
  const notifySaved = useCallback((payload: { version: number } & SavedBaseline) => {
    try {
      channelRef.current?.trigger("client-saved", {
        by: userRef.current.id,
        byName: userRef.current.name,
        version: Number(payload.version) || 0,
        baseline: {
          sab: payload.sab,
          dom: payload.dom,
          duty: payload.duty,
          quotaSab: payload.quotaSab,
          quotaDom: payload.quotaDom,
        },
      })
    } catch {
      // Soketi sin client events: se descarta en silencio.
    }
  }, [])

  const clearRemoteSaved = useCallback(() => {
    setRemoteSaved(null)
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

    const collectMembers = (data: PresenceMembers | null | undefined): RemoteMember[] => {
      const list: RemoteMember[] = []
      const selfId = userRef.current.id
      const push = (id: string, name?: string) => {
        if (id === selfId) return
        if (list.some((member) => member.id === id)) return
        // user_info.name es el username (suele ser email): se guarda lindo.
        list.push({ id: String(id), name: realtimeDisplayName(name) })
      }
      if (!data) return list
      // pusher-js entrega una instancia de Members con .each(...)
      if (typeof data.each === "function") {
        try {
          data.each((member) => push(member.id, member.info?.name))
        } catch {
          // hash de respaldo abajo
        }
      }
      // Respaldo: hash plano {id: info} (nunca un Map).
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
      setRemoteDragging((current) => (current?.id === member.id ? null : current))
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
    // El estado guarda solo la última muestra de red; el render interpola
    // con rAF propio (lerp ~0.25/frame) y extrapola en gaps >150ms.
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
            // Conserva updatedAt/fading de red: el callback interpola a 60fps
            // pero no debe ocultar la falta de señal (fade tras 4s).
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
        // Primera muestra: posición inmediata (sin flash en 0,0).
        setRemoteCursors((current) => {
          if (current.has(data.id)) return current
          const next = new Map(current)
          next.set(data.id, { xPct, yPct, name: displayName, updatedAt: now, fading: false })
          return next
        })
      } else {
        // Refresca la marca de red aunque la spline siga animando.
        setRemoteCursors((current) => {
          const previous = current.get(data.id)
          if (!previous) return current
          if (previous.updatedAt >= now && previous.fading === false) return current
          const next = new Map(current)
          next.set(data.id, { ...previous, name: displayName, updatedAt: now, fading: false })
          return next
        })
      }
      // perfect-cursors interpola hacia el punto (en % — consistente entre
      // pantallas; se renderiza como left/top en % sobre el contenedor, así
      // sobrevive a resize, full-bleed sin transform y scroll de página).
      entry.cursor.addPoint([xPct, yPct])
    })

    // Arrastre ajeno en curso: espejo remoto (ghost + highlight), sin tocar
    // nada local. Se ignora al propio actor: cero loops.
    type DraggingPayload = {
      actor: string
      actorName: string
      isDragging: boolean
      personId?: string | null
      personName?: string | null
      from?: string | null
      overId?: string | null
      overKind?: "cell" | "column" | "slot" | "pool" | null
      overDate?: string | null
      overIndex?: number | null
    }
    channel.bind("client-dragging", (data: DraggingPayload) => {
      if (!data || data.actor === userRef.current.id) return
      const actorId = String(data.actor)
      const actorName = realtimeDisplayName(data.actorName || "Otro supervisor")
      if (data.isDragging) {
        // Detalle vacío (cierre de arrastre reordenado en red): no recrea nada.
        if (!data.personName && !data.overId && !data.personId) return
        const overIndex = typeof data.overIndex === "number" ? data.overIndex : null
        setRemoteDragging({
          id: actorId,
          name: actorName,
          personId: typeof data.personId === "string" ? data.personId : null,
          personName: typeof data.personName === "string" ? data.personName : null,
          from: typeof data.from === "string" ? data.from : null,
          overId: typeof data.overId === "string" ? data.overId : null,
          overKind:
            data.overKind === "cell" ||
            data.overKind === "column" ||
            data.overKind === "slot" ||
            data.overKind === "pool"
              ? data.overKind
              : null,
          overDate: typeof data.overDate === "string" ? data.overDate : null,
          overIndex,
          updatedAt: Date.now(),
        })
        if (draggingTimerRef.current) clearTimeout(draggingTimerRef.current)
        // Sin evento de fin (cierre de pestaña): se limpia solo.
        draggingTimerRef.current = setTimeout(() => {
          draggingTimerRef.current = null
          setRemoteDragging((current) => (current?.id === actorId ? null : current))
        }, 4000)
      } else {
        if (draggingTimerRef.current) clearTimeout(draggingTimerRef.current)
        draggingTimerRef.current = null
        setRemoteDragging((current) => (current?.id === actorId ? null : current))
      }
    })

    // Op granular de otro supervisor: se encola tal cual; el tablero la
    // aplica por LWW (incluye day-guard determinístico). Eco propio: se
    // ignora por firma al encolar.
    channel.bind("client-op", (data: unknown) => {
      const op = parseGuardOp(data)
      if (!op) return
      if (op.v.actor === userRef.current.id) return
      const actorName = realtimeDisplayName(op.actorName || "Otro supervisor")
      enqueueRemoteOps([{ ...op, actorName }])
    })
    channel.bind("client-op-batch", (data: unknown) => {
      if (!Array.isArray(data)) return
      const ops: GuardOp[] = []
      for (const raw of data.slice(0, 10)) {
        const op = parseGuardOp(raw)
        if (!op) continue
        if (op.v.actor === userRef.current.id) continue
        ops.push({ ...op, actorName: realtimeDisplayName(op.actorName || "Otro supervisor") })
      }
      enqueueRemoteOps(ops)
    })

    // Otro supervisor guardó (ya persistido): el tablero adopta la versión,
    // avisa y refresca una sola vez.
    channel.bind("client-saved", (data: SavedNotice) => {
      if (!data || data.by === userRef.current.id) return
      const baseline = data.baseline
      setRemoteSaved({
        by: String(data.by),
        byName: realtimeDisplayName(data.byName || "Otro supervisor"),
        version: Number(data.version) || 0,
        baseline:
          baseline &&
          Array.isArray(baseline.sab) &&
          Array.isArray(baseline.dom) &&
          Array.isArray(baseline.duty)
            ? {
                sab: baseline.sab.map(String),
                dom: baseline.dom.map(String),
                duty: baseline.duty.map(String),
                quotaSab: Number(baseline.quotaSab) || 0,
                quotaDom: Number(baseline.quotaDom) || 0,
              }
            : undefined,
      })
    })

    const cursors = cursorsRef.current
    const netMeta = netMetaRef.current
    return () => {
      // Desmontaje / cambio de vista: desconexión total — unsubscribe +
      // disconnect + dispose de cursors + clear de timers. Sin singletons:
      // nada sobrevive a la navegación.
      channel.unbind_all()
      try {
        pusher.unsubscribe(GUARDIAS_CHANNEL)
      } catch {
        // Ya desuscripto: no-op.
      }
      for (const entry of cursors.values()) entry.cursor.dispose()
      cursors.clear()
      netMeta.clear()
      if (draggingTimerRef.current) {
        clearTimeout(draggingTimerRef.current)
        draggingTimerRef.current = null
      }
      setRemoteCursors(new Map())
      pusher.disconnect()
      pusherRef.current = null
      channelRef.current = null
    }
  }, [realtimeReady, attempt, config, isGuardiasRoute, suspended])

  // Limpieza de timers pendientes al desmontar.
  useEffect(() => {
    return () => {
      if (draggingTimerRef.current) clearTimeout(draggingTimerRef.current)
    }
  }, [])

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

  /** Detalle de arrastre local (throttle ~80ms, ver broadcastDragMove).
   *  Ref armado en efecto (mismo patrón que el cursor): las funciones que
   *  lo leen son simples, sin hooks, para react-hooks/immutability. */
  const dragMoveRef = useRef<ReturnType<typeof throttle> | null>(null)
  useEffect(() => {
    const send = (detail: DragDetailPayload) => {
      try {
        channelRef.current?.trigger("client-dragging", {
          actor: userRef.current.id,
          actorName: userRef.current.name,
          isDragging: true,
          personId: detail.personId ?? null,
          personName: detail.personName ?? null,
          from: detail.from ?? null,
          overId: detail.overId ?? null,
          overKind: detail.overKind ?? null,
          overDate: detail.overDate ?? null,
          overIndex: detail.overIndex ?? null,
        })
      } catch {
        // Soketi sin client events: se descarta en silencio.
      }
    }
    const throttled = throttle(send, DRAG_THROTTLE_MS)
    dragMoveRef.current = throttled
    return () => {
      throttled.cancel()
      dragMoveRef.current = null
    }
  }, [])

  // Suavizado independiente de latencia (solo render local, cero red):
  // - gaps >150ms sin muestra: se extrapola el último vector con addPoint
  //   para que la spline no se congele (slow-3G fluido);
  // - gaps ≥4s: fade-out (fading) y remoción ~400ms después (sin corte seco).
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
          // Horizonte acotado (~350ms) y clamp al tablero: el cursor desliza
          // un poco y se sostiene, nunca se escapa de la pantalla.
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

  // Alcance por visibilidad: oculta → disconnect inmediato + suspende
  // (el efecto de conexión limpia por deps); visible + en /guardias →
  // reconecta. pagehide/beforeunload → disconnect sincrónico.
  useEffect(() => {
    if (!isGuardiasRoute) return
    const disconnectNow = () => {
      const pusher = pusherRef.current
      if (pusher) {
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
      if (draggingTimerRef.current) {
        clearTimeout(draggingTimerRef.current)
        draggingTimerRef.current = null
      }
    }
    const onVisibilityChange = () => {
      if (document.hidden) {
        disconnectNow()
        setSuspended(true)
        setStatus("disconnected")
        setStatusDetail("Pestaña oculta — en vivo pausado")
      } else {
        // Solo reconecta si seguimos en /guardias.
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
    notifySaved,
    broadcastOp,
    broadcastOps,
    setDragging,
    broadcastDragMove,
    remoteOpsSeq,
    drainRemoteOps,
    remoteDragging,
    remoteSaved,
    clearRemoteSaved,
    retry,
  }
}
