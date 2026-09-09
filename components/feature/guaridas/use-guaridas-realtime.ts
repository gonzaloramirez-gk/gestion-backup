"use client"

/**
 * Realtime de /guaridas sobre Soketi (protocolo Pusher) en la VPS.
 *
 * Sala única `presence-guaridas-general`: todos los supervisores comparten
 * el mismo canal (la vista es agregada; no hay fragmentación por célula).
 *
 * La configuración se resuelve EN RUNTIME vía /api/guaridas/realtime-config
 * (envs server-side, nada horneado en el build). A Vercel solo viaja la
 * carga inicial (RSC), `realtime-config` + `realtime-auth` y
 * `saveGuaridasAction`: cero polling, cero refetch automático y cero
 * escrituras hasta Guardar. El tráfico vivo (cursors, drafts) va directo
 * del browser a la VPS por WebSocket.
 *
 * Draft efímero: cada edición local (drop/unassign/reorder/toggle de
 * guardia) se broadcastea como `client-draft` (debounce 200ms) con
 * `{sabKeys, domKeys, onDutyKeys, rows, version, actor, actorName}`.
 * `version` es un reloj Lamport (el empate se rompe por actor): los pares
 * ignoran drafts obsoletos o duplicados. Nada se persiste hasta Guardar.
 *
 * Guardar: `saveGuaridasAction` persiste y luego se emite `client-saved`
 * con la versión base; los pares limpian pendientes coincidentes y
 * refrescan una sola vez. `router.refresh` solo corre tras el Guardar
 * propio o al aplicar un saved remoto, nunca en loop.
 *
 * Requiere `SOKETI_DEFAULT_APP_ENABLE_CLIENT_MESSAGES=1` en Soketi
 * (client events); sin eso los triggers se descartan en silencio.
 */
import { useCallback, useEffect, useRef, useState } from "react"
import Pusher, { type Channel } from "pusher-js"
import { PerfectCursor } from "perfect-cursors"
import throttle from "lodash.throttle"

export type RealtimeStatus = "live" | "basic" | "connecting" | "disconnected"

export type RemoteMember = { id: string; name: string }

export type RemoteCursorState = { xPct: number; yPct: number; name?: string }

/** Color determinista por usuario: cursores vivos y presencia comparten tono. */
export function realtimeColorForId(id: string): string {
  let hash = 0
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0
  return `hsl(${hash % 360} 70% 45%)`
}

/** Una fila del armado tal como viaja en el draft (misma forma que LineupRow del tablero). */
export type DraftRow = { sab: string | null; dom: string | null }

/** Draft efímero de otro supervisor: nunca se persiste, solo se muestra. */
export type GuardDraft = {
  sabKeys: string[]
  domKeys: string[]
  onDutyKeys: string[]
  rows: DraftRow[]
  /** Reloj Lamport del emisor (empate se rompe por actor). */
  version: number
  actor: string
  actorName: string
  /** El emisor seguía arrastrando al emitir (fantasma de arrastre ajeno). */
  isDragging?: boolean
}

/** Aviso de Guardar de otro supervisor (ya persistido en Turso). */
export type SavedNotice = { by: string; byName: string; version: number }

export type RemoteEditor = { id: string; name: string }

/** Otro supervisor arrastrando ahora mismo (evento liviano client-dragging). */
export type RemoteDragging = { id: string; name: string }

type GuaridenRealtimeOptions = {
  /**
   * Deprecado: sala única `presence-guaridas-general` para todos.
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
export const GUARIDAS_CHANNEL = "presence-guaridas-general"

const CURSOR_THROTTLE_MS = 50
const DRAFT_DEBOUNCE_MS = 200
/** Sin drafts del editor durante este lapso se deja de mostrar "Editando X en vivo". */
const EDITOR_IDLE_MS = 3000

export function useGuardenRealtime(options: GuaridenRealtimeOptions) {
  const { currentUserId, currentUserName, containerRef } = options
  const [status, setStatus] = useState<RealtimeStatus>("connecting")
  const [statusDetail, setStatusDetail] = useState<string | null>(null)
  const [members, setMembers] = useState<RemoteMember[]>([])
  const [remoteCursors, setRemoteCursors] = useState<Map<string, RemoteCursorState>>(new Map())
  const [config, setConfig] = useState<RealtimeConfig | null>(null)
  /** 403 de realtime-config: sin permiso, explícito (no básico silencioso). */
  const [forbidden, setForbidden] = useState(false)
  /** Bump manual para reintentar (re-fetch de config + reconexión). */
  const [attempt, setAttempt] = useState(0)
  const [remoteDraft, setRemoteDraft] = useState<GuardDraft | null>(null)
  const [remoteEditor, setRemoteEditor] = useState<RemoteEditor | null>(null)
  const [remoteSaved, setRemoteSaved] = useState<SavedNotice | null>(null)
  const [remoteDragging, setRemoteDragging] = useState<RemoteDragging | null>(null)

  const cursorsRef = useRef<Map<string, CursorEntry>>(new Map())
  const channelRef = useRef<Channel | null>(null)
  const userRef = useRef({ id: currentUserId, name: currentUserName })
  const clockRef = useRef(0)
  const lastSeenVersionRef = useRef(0)
  const pendingDraftRef = useRef<{
    sabKeys: string[]
    domKeys: string[]
    onDutyKeys: string[]
    rows: DraftRow[]
    isDragging: boolean
  } | null>(null)
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const editorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const draggingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [containerSize, setContainerSize] = useState({ width: 1, height: 1 })

  useEffect(() => {
    userRef.current = { id: currentUserId, name: currentUserName }
  }, [currentUserId, currentUserName])

  // Config de Soketi resuelta en runtime (envs server-side). Sin auto-retry:
  // el reintento es manual vía retry() (cero tráfico en loop).
  useEffect(() => {
    let cancelled = false
    fetch("/api/guaridas/realtime-config")
      .then((response) => {
        if (cancelled) return null
        if (response.status === 403) {
          setConfig({ enabled: false })
          setForbidden(true)
          setStatus("disconnected")
          setStatusDetail("Sin permiso para el canal en vivo")
          return null
        }
        if (!response.ok) {
          setConfig({ enabled: false })
          return null
        }
        return response.json() as Promise<RealtimeConfig>
      })
      .then((payload) => {
        if (cancelled || !payload) return
        setConfig(payload.enabled ? payload : { enabled: false })
      })
      .catch(() => {
        if (cancelled) return
        // Sin red no hay modo básico silencioso: Desconectado explícito.
        setConfig({ enabled: false })
        setForbidden(true)
        setStatus("disconnected")
        setStatusDetail("Sin conexión con el servidor")
      })
    return () => {
      cancelled = true
    }
  }, [attempt])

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
  const effectiveStatus: RealtimeStatus = !config
    ? "connecting"
    : forbidden
      ? "disconnected"
      : !realtimeReady
        ? "basic"
        : status

  /** Reintento manual: re-fetch de config + reconexión al canal. */
  const retry = useCallback(() => {
    setStatus("connecting")
    setStatusDetail(null)
    setForbidden(false)
    setAttempt((value) => value + 1)
  }, [])

  /** Envía el draft pendiente (si hay) con versión Lamport nueva. */
  const flushDraft = useCallback(() => {
    const pending = pendingDraftRef.current
    pendingDraftRef.current = null
    draftTimerRef.current = null
    if (!pending) return
    clockRef.current += 1
    const version = clockRef.current
    try {
      channelRef.current?.trigger("client-draft", {
        sabKeys: pending.sabKeys,
        domKeys: pending.domKeys,
        onDutyKeys: pending.onDutyKeys,
        rows: pending.rows,
        version,
        actor: userRef.current.id,
        actorName: userRef.current.name,
        isDragging: pending.isDragging,
      })
    } catch {
      // Soketi sin client events: se descarta en silencio.
    }
  }, [])

  /**
   * Encola el draft local (debounce 200ms). Llamar en cada
   * drop/unassign/reorder/toggle de guardia cuando el estado es live.
   * `isDragging` indica si el emisor sigue arrastrando (fantasma ajeno).
   */
  const broadcastDraft = useCallback(
    (
      sabKeys: string[],
      domKeys: string[],
      onDutyKeys: string[],
      rows: DraftRow[],
      isDragging = false,
    ) => {
      pendingDraftRef.current = { sabKeys, domKeys, onDutyKeys, rows, isDragging }
      if (draftTimerRef.current) return
      draftTimerRef.current = setTimeout(() => {
        flushDraft()
      }, DRAFT_DEBOUNCE_MS)
    },
    [flushDraft],
  )

  /**
   * Avisa si el usuario local está arrastrando (evento liviano, sin draft).
   * Llamar en onDragStart/onDragEnd/onDragCancel cuando el estado es live.
   * No toca el armado: solo muestra "X está moviendo…" en los pares.
   */
  const setDragging = useCallback((isDragging: boolean) => {
    try {
      channelRef.current?.trigger("client-dragging", {
        actor: userRef.current.id,
        actorName: userRef.current.name,
        isDragging,
      })
    } catch {
      // Soketi sin client events: se descarta en silencio.
    }
  }, [])

  /**
   * Avisa al resto que se guardó (baseline para limpiar pendientes).
   * Hace flush del draft pendiente primero y devuelve la versión base.
   */
  const notifySaved = useCallback(() => {
    flushDraft()
    const version = clockRef.current
    try {
      channelRef.current?.trigger("client-saved", {
        by: userRef.current.id,
        byName: userRef.current.name,
        version,
      })
    } catch {
      // Soketi sin client events: se descarta en silencio.
    }
    return version
  }, [flushDraft])

  const clearRemoteDraft = useCallback(() => {
    setRemoteDraft(null)
  }, [])

  const clearRemoteSaved = useCallback(() => {
    setRemoteSaved(null)
  }, [])

  useEffect(() => {
    if (!realtimeReady || !config?.key || !config.host) {
      return
    }

    const pusher = new Pusher(config.key, {
      cluster: "mt1", // irrelevante con wsHost propio, pero el SDK lo pide
      wsHost: config.host,
      wsPort: config.port ?? 443,
      wssPort: config.port ?? 443,
      forceTLS: config.secure !== false,
      enabledTransports: ["ws", "wss"],
      authEndpoint: "/api/guaridas/realtime-auth",
    })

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

    const channel = pusher.subscribe(GUARIDAS_CHANNEL)
    channelRef.current = channel

    const collectMembers = (data: PresenceMembers | null | undefined): RemoteMember[] => {
      const list: RemoteMember[] = []
      const selfId = userRef.current.id
      const push = (id: string, name?: string) => {
        if (id === selfId) return
        if (list.some((member) => member.id === id)) return
        list.push({ id: String(id), name: name ?? "—" })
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
        { id: member.id, name: member.info?.name ?? "—" },
      ])
    })
    channel.bind("pusher:member_removed", (member: { id: string }) => {
      if (!member) return
      setMembers((current) => current.filter((m) => m.id !== member.id))
      setRemoteDragging((current) => (current?.id === member.id ? null : current))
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
      let entry = cursorsRef.current.get(data.id)
      if (!entry) {
        const cursor = new PerfectCursor((position: number[]) => {
          setRemoteCursors((current) => {
            const next = new Map(current)
            next.set(data.id, { xPct: position[0], yPct: position[1], name: data.name })
            return next
          })
        })
        entry = { cursor }
        cursorsRef.current.set(data.id, entry)
      }
      // perfect-cursors interpola hacia el punto (en % — consistente entre
      // pantallas; se renderiza como left/top en % sobre el contenedor, así
      // sobrevive a resize, full-bleed sin transform y scroll de página).
      entry.cursor.addPoint([data.xPct, data.yPct])
    })

    // Arrastre ajeno en curso: aviso liviano sin draft (no pisa nada local).
    channel.bind(
      "client-dragging",
      (data: { actor: string; actorName: string; isDragging: boolean }) => {
        if (!data || data.actor === userRef.current.id) return
        const actorId = String(data.actor)
        const actorName = String(data.actorName || "Otro supervisor")
        if (data.isDragging) {
          setRemoteDragging({ id: actorId, name: actorName })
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
      },
    )

    // Draft efímero de otro supervisor: Lamport + actor, ignora propios,
    // obsoletos y duplicados. El tablero decide aplicar o encolar.
    channel.bind("client-draft", (data: GuardDraft) => {
      if (!data || data.actor === userRef.current.id) return
      const version = Number(data.version) || 0
      if (version <= lastSeenVersionRef.current) return
      lastSeenVersionRef.current = version
      if (version > clockRef.current) clockRef.current = version
      setRemoteDraft({
        sabKeys: Array.isArray(data.sabKeys) ? data.sabKeys : [],
        domKeys: Array.isArray(data.domKeys) ? data.domKeys : [],
        onDutyKeys: Array.isArray(data.onDutyKeys) ? data.onDutyKeys : [],
        rows: Array.isArray(data.rows) ? data.rows : [],
        version,
        actor: String(data.actor),
        actorName: String(data.actorName || "Otro supervisor"),
        isDragging: data.isDragging === true,
      })
      setRemoteEditor({ id: String(data.actor), name: String(data.actorName || "Otro supervisor") })
      if (data.isDragging === true) {
        const actorId = String(data.actor)
        const actorName = String(data.actorName || "Otro supervisor")
        setRemoteDragging({ id: actorId, name: actorName })
        if (draggingTimerRef.current) clearTimeout(draggingTimerRef.current)
        draggingTimerRef.current = setTimeout(() => {
          draggingTimerRef.current = null
          setRemoteDragging((current) => (current?.id === actorId ? null : current))
        }, 4000)
      }
      if (editorTimerRef.current) clearTimeout(editorTimerRef.current)
      const actorId = String(data.actor)
      editorTimerRef.current = setTimeout(() => {
        editorTimerRef.current = null
        setRemoteEditor((current) => (current?.id === actorId ? null : current))
      }, EDITOR_IDLE_MS)
    })

    // Otro supervisor guardó (ya persistido): el tablero limpia pendientes,
    // avisa y refresca una sola vez.
    channel.bind("client-saved", (data: SavedNotice) => {
      if (!data || data.by === userRef.current.id) return
      setRemoteSaved({
        by: String(data.by),
        byName: String(data.byName || "Otro supervisor"),
        version: Number(data.version) || 0,
      })
    })

    const cursors = cursorsRef.current
    return () => {
      channel.unbind_all()
      pusher.unsubscribe(GUARIDAS_CHANNEL)
      for (const entry of cursors.values()) entry.cursor.dispose()
      cursors.clear()
      setRemoteCursors(new Map())
      pusher.disconnect()
      channelRef.current = null
    }
  }, [realtimeReady, attempt, config])

  // Limpieza de timers pendientes al desmontar.
  useEffect(() => {
    return () => {
      if (draftTimerRef.current) clearTimeout(draftTimerRef.current)
      if (editorTimerRef.current) clearTimeout(editorTimerRef.current)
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
    broadcastDraft,
    setDragging,
    remoteDraft,
    clearRemoteDraft,
    remoteEditor,
    remoteDragging,
    remoteSaved,
    clearRemoteSaved,
    retry,
  }
}
