"use client"

import { createContext, useCallback, useMemo, useState } from "react"

/**
 * Ajustes del juego. El tema NO es un ajuste: la app es solo oscura
 * (`forcedTheme` en el layout). Antes `darkMode` agregaba/quitaba la clase
 * `dark` de `<html>`, así que entrar al wordle podía devolver toda la app a
 * claro; se eliminó junto con el botón del header.
 */
export interface AppSettingsProps {
  hardMode: boolean
  colorBlindMode: boolean
}

export const INITIAL_APP_SETTINGS = {
  hardMode: false,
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
  const [settings, setSettings] = useState<AppSettingsProps>(() => {
    if (typeof window === "undefined") return INITIAL_APP_SETTINGS
    try {
      const raw = localStorage.getItem("wordle")
      if (raw) {
        const parsed = JSON.parse(raw) as { settings?: Partial<AppSettingsProps> }
        if (parsed?.settings) {
          return {
            hardMode: Boolean(parsed.settings.hardMode),
            colorBlindMode: Boolean(parsed.settings.colorBlindMode),
          }
        }
      }
    } catch {}
    localStorage.setItem("wordle", JSON.stringify({ settings: INITIAL_APP_SETTINGS }))
    return INITIAL_APP_SETTINGS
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