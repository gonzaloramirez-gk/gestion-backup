/* Service worker trivial — browser-native-notifications (Fase 1).
 *
 * Solo maneja `notificationclick` → focus de la pestaña existente (o
 * `openWindow("/")` si no hay ninguna controlada). SIN listener de push ni de
 * fetch: el push con pestaña cerrada es Fase 2 (VAPID + suscripciones).
 *
 * `skipWaiting()` + `clients.claim()` evitan un SW stale cuando Fase 2
 * actualice este archivo.
 */
self.addEventListener("install", () => {
  self.skipWaiting()
})

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener("notificationclick", (event) => {
  event.notification.close()
  event.waitUntil(
    self.clients.matchAll({ type: "window" }).then((clientList) => {
      const client = clientList.find((c) => "focus" in c)
      if (client) return client.focus()
      return self.clients.openWindow("/")
    }),
  )
})