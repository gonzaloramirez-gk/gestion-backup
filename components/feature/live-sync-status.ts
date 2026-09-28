"use client"

import { useEffect, useState } from "react"

export const LIVE_SYNC_STATUS_EVENT = "tracker:live-sync-status"

export type LiveTaskSync = { taskId: string; lastSyncedAt: string | null }
export type LiveSyncStatusDetail = { taskSyncs: LiveTaskSync[] }

/** Read operational task stamps pushed by SyncWatcher without a server render. */
export function useLiveTaskSyncStatus(taskId: string, initial: string | null | undefined): string | null {
  const [lastSyncedAt, setLastSyncedAt] = useState(initial ?? null)

  useEffect(() => {
    function onStatus(event: Event) {
      const detail = (event as CustomEvent<LiveSyncStatusDetail>).detail
      const task = detail?.taskSyncs?.find((item) => item.taskId === taskId)
      if (task) setLastSyncedAt(task.lastSyncedAt)
    }
    window.addEventListener(LIVE_SYNC_STATUS_EVENT, onStatus)
    return () => window.removeEventListener(LIVE_SYNC_STATUS_EVENT, onStatus)
  }, [taskId])

  return lastSyncedAt
}

/** Subscribe once when a page renders many task timestamps (PM drilldown). */
export function useLiveTaskSyncStatuses(): ReadonlyMap<string, string | null> {
  const [taskSyncs, setTaskSyncs] = useState<ReadonlyMap<string, string | null>>(() => new Map())

  useEffect(() => {
    function onStatus(event: Event) {
      const detail = (event as CustomEvent<LiveSyncStatusDetail>).detail
      if (!detail?.taskSyncs) return
      const incoming = new Map(detail.taskSyncs.map((task) => [task.taskId, task.lastSyncedAt]))
      setTaskSyncs((current) => {
        if (current.size === incoming.size && [...incoming].every(([id, stamp]) => current.get(id) === stamp)) {
          return current
        }
        return incoming
      })
    }
    window.addEventListener(LIVE_SYNC_STATUS_EVENT, onStatus)
    return () => window.removeEventListener(LIVE_SYNC_STATUS_EVENT, onStatus)
  }, [])

  return taskSyncs
}
