"use client"

/**
 * Realtime de /guaridas sobre Soketi (protocolo Pusher) en la VPS.
 *
 * La configuración se resuelve EN RUNTIME vía /api/guaridas/realtime-config
 * (envs server-side, nada horneado en el build). Con Soketi activo:
 *  - canal presence-guaridas-<celula>: presencia (quién está mirando) +
 *    cursors en vivo (client events, throttle 50ms) + refresh instantáneo
 *    cuando otro guarda ("client-saved").
 * Sin Soketi (o sin envs): fallback a polling suave (15s, solo tab visible)
 * — el tablero funciona igual, solo se pierden cursors/presencia.
 */
import { useEffect, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import Pusher, { type Channel } from "pusher-js"
import { PerfectCursor } from "perfect-cursors"
import throttle from "lodash.throttle"

export type RealtimeStatus = "live" | "basic" | "connecting"

export type RemoteMember = { id: string; name: string }

export type RemoteCursorState = { xPct: number; yPct: number }

type GuaridenRealtimeOptions = {
  /** Slug del canal (celula normalizada). Vacío = sin canal. */
  channelSlug: string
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

const CURSOR_THROTTLE_MS = 50

export function useGuardenRealtime(options: GuaridenRealtimeOptions) {
  const router = useRouter()
  const { channelSlug, currentUserId, currentUserName, containerRef } = options
  const [status, setStatus] = useState<RealtimeStatus>("connecting")
  const [members, setMembers] = useState<RemoteMember[]>([])
  const [remoteCursors, setRemoteCursors] = useState<Map<string, RemoteCursorState>>(new Map())
  const [config, setConfig] = useState<RealtimeConfig | null>(null)

  const cursorsRef = useRef<Map<string, CursorEntry>>(new Map())
  const channelRef = useRef<Channel | null>(null)
  const [containerSize, setContainerSize] = useState({ width: 1, height: 1 })

  // Config de Soketi resuelta en runtime (envs server-side).
  useEffect(() => {
    let cancelled = false
    fetch("/api/guaridas/realtime-config")
      .then((response) => (response.ok ? response.json() : { enabled: false }))
      .then((payload: RealtimeConfig) => {
        if (!cancelled) setConfig(payload.enabled ? payload : { enabled: false })
      })
      .catch(() => {
        if (!cancelled) setConfig({ enabled: false })
      })
    return () => {
      cancelled = true
    }
  }, [])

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

  // Sin config de Soketi (o sin canal): estado "basic" derivado.
  const effectiveStatus: RealtimeStatus =
    !realtimeReady || !channelSlug ? "basic" : status

  useEffect(() => {
    if (!realtimeReady || !channelSlug || !config?.key || !config.host) {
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

    pusher.connection.bind("connected", () => setStatus("live"))
    pusher.connection.bind("disconnected", () => setStatus("connecting"))

    const channel = pusher.subscribe(`presence-guaridas-${channelSlug}`)
    channelRef.current = channel

    channel.bind("pusher:subscription_succeeded", (data: { members: Map<string, unknown> }) => {
      setStatus("live")
      const list: RemoteMember[] = []
      data.members.forEach((info, id) => {
        if (id === currentUserId) return
        const userInfo = info as { name?: string }
        list.push({ id: String(id), name: userInfo.name ?? "—" })
      })
      setMembers(list)
    })
    channel.bind("pusher:member_added", (member: { id: string; info: { name?: string } }) => {
      if (member.id === currentUserId) return
      setMembers((current) => [
        ...current.filter((m) => m.id !== member.id),
        { id: member.id, name: member.info.name ?? "—" },
      ])
    })
    channel.bind("pusher:member_removed", (member: { id: string }) => {
      setMembers((current) => current.filter((m) => m.id !== member.id))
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

    // Cursor remoto: el remitente manda {xPct, yPct, id, name}.
    channel.bind("client-cursor", (data: { xPct: number; yPct: number; id: string; name: string }) => {
      if (!data || data.id === currentUserId) return
      let entry = cursorsRef.current.get(data.id)
      if (!entry) {
        const cursor = new PerfectCursor((position: number[]) => {
          setRemoteCursors((current) => {
            const next = new Map(current)
            next.set(data.id, { xPct: position[0], yPct: position[1] })
            return next
          })
        })
        entry = { cursor }
        cursorsRef.current.set(data.id, entry)
      }
      // perfect-cursors interpola hacia el punto (en % — consistente entre
      // pantallas; se multiplica por el tamaño del contenedor al renderizar).
      entry.cursor.addPoint([data.xPct, data.yPct])
    })

    // Otro usuario guardó → refrescamos datos del server en silencio.
    channel.bind("client-saved", () => {
      router.refresh()
    })

    const cursors = cursorsRef.current
    return () => {
      channel.unbind_all()
      pusher.unsubscribe(`presence-guaridas-${channelSlug}`)
      for (const entry of cursors.values()) entry.cursor.dispose()
      cursors.clear()
      setRemoteCursors(new Map())
      pusher.disconnect()
      channelRef.current = null
    }
  }, [realtimeReady, channelSlug, currentUserId, router, config])

  // Fallback básico: polling 15s con tab visible (solo en modo basic).
  useEffect(() => {
    if (typeof window === "undefined") return
    if (effectiveStatus === "live") return
    const interval = setInterval(() => {
      if (document.visibilityState !== "visible") return
      router.refresh()
    }, 15_000)
    return () => clearInterval(interval)
  }, [effectiveStatus, router])

  /** Emite el cursor local (llamar en onMouseMove del tablero). Throttle
      estable: se arma en efecto sobre un ref, sin tocar refs en render. */
  const emitCursorRef = useRef<(xPct: number, yPct: number) => void>(() => {})
  useEffect(() => {
    const send = (xPct: number, yPct: number) => {
      channelRef.current?.trigger("client-cursor", {
        xPct,
        yPct,
        id: currentUserId,
        name: currentUserName,
      })
    }
    const throttled = throttle(send, CURSOR_THROTTLE_MS)
    emitCursorRef.current = throttled
    return () => {
      throttled.cancel()
      emitCursorRef.current = () => {}
    }
  }, [currentUserId, currentUserName])

  function handleMouseMove(event: React.MouseEvent<HTMLElement>) {
    if (effectiveStatus !== "live") return
    const element = containerRef.current
    if (!element) return
    const rect = element.getBoundingClientRect()
    const xPct = ((event.clientX - rect.left) / rect.width) * 100
    const yPct = ((event.clientY - rect.top) / rect.height) * 100
    emitCursorRef.current(Number(xPct.toFixed(2)), Number(yPct.toFixed(2)))
  }

  /** Avisa al resto que se guardó (el propio refresh lo hace cada cliente). */
  const notifySaved = () => {
    channelRef.current?.trigger("client-saved", { by: currentUserId })
  }

  return { status: effectiveStatus, members, remoteCursors, containerSize, handleMouseMove, notifySaved }
}
