/**
 * Diff de ids de notificaciones — browser-native-notifications (Fase 1).
 *
 * `newNotificationIds` es el helper puro que reemplaza el diff por conteo del
 * bell: con el set de ids ya vistos y la lista actual (DESC de la API),
 * devuelve qué ids son nuevos preservando el orden de `current`. El baseline
 * del primer poll vive en el caller (siembra `seenIds` y no dispara).
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"

import { newNotificationIds } from "@/lib/domain/notification"

describe("newNotificationIds — diff por ids para el bell", () => {
  it("baseline: primer poll con el mismo set ya visto → [] (el caller siembra seenIds y no dispara)", () => {
    const firstPoll = ["a", "b"]
    const seenIds = new Set(firstPoll)
    assert.deepEqual(newNotificationIds([...seenIds], firstPoll), [])
  })

  it("sin historial previo: con prevSeen vacío TODO current es nuevo — el caller siembra en el primer poll y no dispara (baseline caller-side)", () => {
    assert.deepEqual(newNotificationIds([], ["a", "b"]), ["a", "b"])
  })

  it("ids nuevos: [a,b] ya vistos → llega [a,b,c] → [c]", () => {
    assert.deepEqual(newNotificationIds(["a", "b"], ["a", "b", "c"]), ["c"])
  })

  it("sin cambios: [a] ya visto → [a] actual → []", () => {
    assert.deepEqual(newNotificationIds(["a"], ["a"]), [])
  })

  it("viejos que re-aparecen no re-notifican: [a,b] vistos → [b] actual → []", () => {
    assert.deepEqual(newNotificationIds(["a", "b"], ["b"]), [])
  })

  it("múltiples nuevos preservando el orden DESC de current: [a] visto → [c,b,a] → [c,b]", () => {
    assert.deepEqual(newNotificationIds(["a"], ["c", "b", "a"]), ["c", "b"])
  })
})