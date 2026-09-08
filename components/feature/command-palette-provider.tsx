"use client"

import { useRef, useState } from "react"

import { CommandPalette } from "@/components/feature/command-palette"
import { getPaletteDataAction } from "@/lib/actions/palette"
import type { Member, Task } from "@/lib/domain"

/**
 * Client wrapper that mounts the global ⌘K palette. Data lazy-loads on first
 * open (server action) so the root layout never pays the roster + task-list
 * queries on every render.
 */
export function CommandPaletteProvider() {
  const [data, setData] = useState<{ members: Member[]; tasks: Task[] } | null>(null)
  const loadingRef = useRef(false)

  function loadOnFirstOpen() {
    if (data || loadingRef.current) return
    loadingRef.current = true
    void getPaletteDataAction().then((result) => {
      loadingRef.current = false
      if (result.ok) setData(result.data)
    })
  }

  return (
    <CommandPalette
      members={data?.members ?? []}
      tasks={data?.tasks ?? []}
      onFirstOpen={loadOnFirstOpen}
    />
  )
}
