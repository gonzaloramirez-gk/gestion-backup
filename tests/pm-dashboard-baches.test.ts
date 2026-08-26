/**
 * Regresión crítica: los baches NUNCA cruzan de un día al otro (jornada
 * 9:00–18:00). Bug original: el action calculaba gaps entre filas
 * consecutivas SIN agrupar por día → "16:49 → 09:08" (día 1 → día 2) como
 * bache gigante. También fija: ventana fin→inicio (no start→start), piso
 * de 10 min y gracia de almuerzo.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { computeBacheWindows } from "@/lib/actions/pm-dashboard-core"

const MEMBER = "member-1"
const THRESHOLD = 10 * 60

describe("computeBacheWindows — baches por día", () => {
  it("NO genera bache entre la última tarea de un día y la primera del siguiente", () => {
    const rows = [
      // Día 1: jornada normal con un bache real de 25 min.
      { start: "2026-08-24 09:05:00", end: "2026-08-24 09:10:00" },
      { start: "2026-08-24 09:40:00", end: "2026-08-24 09:50:00" },
      // Última tarea del día 1: termina 16:49.
      { start: "2026-08-24 16:30:00", end: "2026-08-24 16:49:00" },
      // Primera tarea del día 2: arranca 09:08. ESTO NO ES UN BACHE.
      { start: "2026-08-25 09:08:00", end: "2026-08-25 09:15:00" },
    ]

    const windows = computeBacheWindows(rows, MEMBER, THRESHOLD)

    // Los baches reales del día 1 sí cuentan (30 min entre las dos primeras),
    // pero NINGUNA ventana puede cruzar al día siguiente.
    assert.ok(windows.length >= 1)
    for (const window of windows) {
      assert.equal(window.date, "2026-08-24", `ventana fuera del día: ${window.date}`)
      assert.ok(window.to > window.from, `ventana invertida: ${window.from} → ${window.to}`)
    }
    assert.ok(
      !windows.some((window) => window.from === "16:49" && window.to === "09:08"),
      "el gap de un día al otro se filtró como bache",
    )
  })

  it("la ventana va del FIN de la tarea anterior al INICIO de la siguiente (no start→start)", () => {
    const rows = [
      { start: "2026-08-24 10:00:00", end: "2026-08-24 10:14:00" },
      { start: "2026-08-24 10:30:00", end: "2026-08-24 10:40:00" },
    ]

    const windows = computeBacheWindows(rows, MEMBER, THRESHOLD)

    assert.equal(windows.length, 1)
    // start→start serían 30 min; fin→inicio son 16 min reales.
    assert.deepEqual(windows[0], { date: "2026-08-24", from: "10:14", to: "10:30", minutes: 16 })
  })

  it("los gaps menores al piso de 10 min no son baches", () => {
    const rows = [
      { start: "2026-08-24 10:00:00", end: "2026-08-24 10:03:00" },
      { start: "2026-08-24 10:12:00", end: "2026-08-24 10:15:00" },
    ]

    const windows = computeBacheWindows(rows, MEMBER, THRESHOLD)

    assert.equal(windows.length, 0)
  })

  it("la gracia de almuerzo (12:55–14:05) no genera bache", () => {
    const rows = [
      { start: "2026-08-24 12:50:00", end: "2026-08-24 12:55:00" },
      { start: "2026-08-24 14:05:00", end: "2026-08-24 14:10:00" },
    ]

    const windows = computeBacheWindows(rows, MEMBER, THRESHOLD)

    assert.equal(windows.length, 0)
  })

  it("caso lote (mismo start): el gap va del finish anterior al finish actual", () => {
    const rows = [
      { start: "2026-08-24 10:00:00", end: "2026-08-24 10:05:00" },
      { start: "2026-08-24 10:00:00", end: "2026-08-24 10:25:00" },
    ]

    const windows = computeBacheWindows(rows, MEMBER, THRESHOLD)

    assert.equal(windows.length, 1)
    assert.equal(windows[0]!.from, "10:05")
    assert.equal(windows[0]!.to, "10:25")
  })
})
