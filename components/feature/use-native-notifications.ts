"use client"

/**
 * Hook de notificaciones nativas del browser (browser-native-notifications,
 * Fase 1) — in-tab, Notifications API + service worker trivial.
 *
 * Registra /sw.js (solo `notificationclick` → focus), expone soporte, permiso
 * y la preferencia del usuario (localStorage). El disparo de la notificación
 * lo hace el bell cuando el polling detecta ids nuevos con la pestaña oculta.
 * Web push con pestaña cerrada es Fase 2 (VAPID + suscripciones).
 */
import { useCallback, useEffect, useState } from "react"

const PREF_KEY = "tracker:desktop-notifications"

export function useNativeNotifications() {
  const [supported] = useState(
    () => typeof window !== "undefined" && "Notification" in window,
  )
  const [permission, setPermission] = useState<NotificationPermission | null>(null)
  const [enabled, setEnabledState] = useState(false)

  useEffect(() => {
    if (!supported) return
    setPermission(Notification.permission)
    // Leer post-hidratación: el bell es SSR, localStorage no existe durante el
    // render → leer acá evita hydration mismatch.
    setEnabledState(localStorage.getItem(PREF_KEY) === "1")
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker
        .register("/sw.js", { updateViaCache: "none" })
        .catch(() => {
          /* best-effort: sin SW, el toggle simplemente no notifica */
        })
    }
  }, [supported])

  const setEnabled = useCallback(
    async (next: boolean) => {
      if (!supported) return
      if (next) {
        let p = Notification.permission
        if (p === "default") {
          p = await Notification.requestPermission()
          setPermission(p)
        }
        if (p === "granted") {
          localStorage.setItem(PREF_KEY, "1")
          setEnabledState(true)
        }
        // denied → no se persiste; la UI muestra un hint a settings del sitio.
      } else {
        localStorage.removeItem(PREF_KEY)
        setEnabledState(false)
      }
    },
    [supported],
  )

  return { supported, permission, enabled, setEnabled }
}
