"use client"

import { createContext, useCallback, useEffect, useMemo, useState } from "react"

export interface AppSettingsProps {
  hardMode: boolean
  darkMode: boolean
  colorBlindMode: boolean
}

export const INITIAL_APP_SETTINGS = {
  hardMode: false,
  darkMode: false,
  colorBlindMode: false,
} as AppSettingsProps

interface AppContextValue {
  isPlaying: boolean
  startPlaying: () => void
  settings: AppSettingsProps
  toggleSettings: (key: keyof AppSettingsProps) => void
  instructionModalOpen: boolean
  toggleInstructionModal: () => void
}

const AppContext = createContext<AppContextValue | null>(null)
export default AppContext

export function useApp() {
  const ctx = React.useContext(AppContext)
  if (!ctx) throw new Error("AppContext missing")
  return ctx
}

import * as React from "react"

export function AppProvider({ children }: { children: React.ReactNode }) {
  const prefersDark = typeof window !== "undefined" && !!window.matchMedia?.("(prefers-color-scheme: dark)").matches
  const [settings, setSettings] = useState<AppSettingsProps>(() => {
    if (typeof window === "undefined") return INITIAL_APP_SETTINGS
    try {
      const raw = localStorage.getItem("wordle")
      if (raw) {
        const parsed = JSON.parse(raw) as { settings?: AppSettingsProps }
        if (parsed?.settings) return parsed.settings
      }
    } catch {}
    if (localStorage.getItem("wordle") === null) {
      localStorage.setItem("wordle", JSON.stringify({ settings: { ...INITIAL_APP_SETTINGS, darkMode: prefersDark } }))
    }
    return { ...INITIAL_APP_SETTINGS, darkMode: prefersDark }
  })
  const [isPlaying, setIsPlaying] = useState(false)
  const [instructionModalOpen, setInstructionModalOpen] = useState(false)

  const startPlaying = useCallback(() => setIsPlaying(true), [])
  const toggleInstructionModal = useCallback(() => setInstructionModalOpen((c) => !c), [])

  const toggleSettings = useCallback((key: keyof AppSettingsProps) => {
    setSettings((curr) => {
      const next = { ...curr, [key]: !curr[key] }
      localStorage.setItem("wordle", JSON.stringify({ settings: next }))
      return next
    })
  }, [])

  useEffect(() => {
    if (settings.darkMode) document.documentElement.classList.add("dark")
    else document.documentElement.classList.remove("dark")
  }, [settings.darkMode])

  const value = useMemo(
    () => ({
      isPlaying,
      startPlaying,
      settings,
      toggleSettings,
      instructionModalOpen,
      toggleInstructionModal,
    }),
    [isPlaying, settings, instructionModalOpen, startPlaying, toggleSettings, toggleInstructionModal],
  )

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>
}