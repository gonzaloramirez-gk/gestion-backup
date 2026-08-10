"use client"

/**
 * Auto-refresh del dashboard: consulta /api/sync-status cada `intervalMs`
 * (default 30s). Cuando el timestamp del último sync cambia, hace
 * router.refresh() para re-renderizar los server components con data nueva
 * de Turso. Si no cambió, no hace nada — cero carga innecesaria.
 *
 * Renderiza null: es un watcher, no UI.
 */
import { useRouter } from "next/navigation"
import { useEffect, useRef } from "react"

type SyncStatus = { lastSyncedAt: string | null }

export function SyncWatcher({
  intervalMs = 30_000,
  initialLastSyncedAt = null,
}: {
  intervalMs?: number
  initialLastSyncedAt?: string | null
}) {
  const router = useRouter()
  const lastSeen = useRef<string | null>(initialLastSyncedAt)
  const timer = useRef<ReturnType<typeof setInterval> | null>(null)

  useEffect(() => {
    let stopped = false

    async function check() {
      try {
        const res = await fetch("/api/sync-status", { cache: "no-store" })
        if (!res.ok) return
        const data: SyncStatus = await res.json()
        if (stopped) return
        if (data.lastSyncedAt && data.lastSyncedAt !== lastSeen.current) {
          lastSeen.current = data.lastSyncedAt
          router.refresh()
        }
      } catch {
        // Red caída o error transitorio: el próximo tick reintenta solo.
      }
    }

    check()
    timer.current = setInterval(check, intervalMs)
    return () => {
      stopped = true
      if (timer.current) clearInterval(timer.current)
    }
  }, [router, intervalMs])

  return null
}
