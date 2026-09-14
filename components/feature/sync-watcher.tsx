"use client"

/**
 * Auto-refresh vivo: consulta /api/sync-status cada `intervalMs`
 * (default 120s — CAPA 1: el endpoint es O(1) pero cada poll es un round
 * trip facturado; 45s → 120s baja el costo ~2.6x sin perder frescura
 * visible: el worker emite cambios cada 5 min como máximo) pero SOLO con
 * la pestaña visible. Cuando la versión
 * combinada de datos cambia (sync de planillas O entregas Supabase del
 * worker de la VPS), hace router.refresh() para re-renderizar los server
 * components con lo nuevo de Turso. Si no cambió, no hace nada.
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

const POLL_INTERVAL_MS = 120_000

type Seen = { scheme: "version" | "legacy"; value: string | null }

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

    function serverSeen(data: SyncStatus): Seen {
      if (data.dataVersion != null) return { scheme: "version", value: data.dataVersion }
      return { scheme: "legacy", value: data.lastSyncedAt }
    }

    async function check() {
      // Solo pestaña visible: en background no se fetchea nada.
      if (document.visibilityState !== "visible") return
      try {
        const res = await fetch("/api/sync-status", { cache: "no-store" })
        if (!res.ok) return
        const data: SyncStatus = await res.json()
        if (stopped) return
        const current = serverSeen(data)
        const prev = seen.current
        // Primera observación o cambio de esquema: adoptar sin refresh (la
        // página recién hizo SSR fresco; refrescar sería trabajo inútil).
        if (prev.value === null || prev.scheme !== current.scheme) {
          seen.current = current
          return
        }
        if (current.value !== prev.value) {
          seen.current = current
          router.refresh()
        }
      } catch {
        // Red caída o error transitorio: el próximo tick reintenta solo.
      }
    }

    function onVisibility(): void {
      // Al volver a la pestaña, chequear ya (sin esperar al próximo tick).
      if (document.visibilityState === "visible") void check()
    }

    void check()
    timer.current = setInterval(() => void check(), intervalMs)
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      stopped = true
      if (timer.current) clearInterval(timer.current)
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [router, intervalMs])

  return null
}
