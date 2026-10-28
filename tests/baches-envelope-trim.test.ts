/**
 * Envolventes en baches (2026-10-28).
 *
 * Caso real: carla.boari en 1P-1IF el 2026-10-28. La plataforma le entregó DOS
 * filas a las 11:48:29; trabajó una y la otra quedó abierta hasta las 14:01:38
 * mientras hacía 30 tareas. Como `duration = completed_at − captured_at`, esa
 * fila llega como una "tarea" de 2 h 13 min que CONTIENE a las 30 reales, y el
 * motor le emitía un self-bache de 1 h 7 min ("En tarea") tapando trabajo real.
 *
 * Regla: al intervalo que contiene estrictamente a otro se le restan los
 * contenidos. La unión se preserva, así que ningún hueco real aparece ni
 * desaparece; sólo cambia la atribución por tarea.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { buildNetGaps, trimEnvelopeIntervals } from "@/lib/domain/seguimiento"

/** ms UTC de un wall-clock ART del 2026-10-28. */
const at = (hhmmss: string): number => new Date(`2026-10-28T${hhmmss}-03:00`).getTime()
const iv = (from: string, to: string) => ({ startMs: at(from), endMs: at(to) })

/** 30 tareas encadenadas de 144 s: 11:48:29 → 13:00:27 (el día real de Carla). */
function carlaChain(): Array<{ startMs: number; endMs: number }> {
  const start = at("11:48:29")
  return Array.from({ length: 30 }, (_, i) => ({
    startMs: start + i * 144_000,
    endMs: start + (i + 1) * 144_000,
  }))
}

describe("trimEnvelopeIntervals", () => {
  it("al contenedor se le restan los contenidos y conserva la metadata", () => {
    const envelope = { ...iv("11:48:29", "14:01:38"), key: "schema-1" }
    const child = iv("11:48:29", "13:00:27")
    const out = trimEnvelopeIntervals([envelope, child])
    // El contenedor queda sólo con lo que no cubre el hijo.
    const pieces = out.filter((p) => "key" in p).map((p) => [p.startMs, p.endMs])
    assert.deepEqual(pieces, [[at("13:00:27"), at("14:01:38")]])
    assert.equal(out.length, 2, "el hijo sigue estando")
    for (const p of out) if ("key" in p) assert.equal(p.key, "schema-1")
  })

  it("la unión se preserva exacta", () => {
    const items = [...carlaChain(), iv("11:48:29", "14:01:38"), iv("13:00:28", "14:01:46")]
    const unionSeconds = (list: Array<{ startMs: number; endMs: number }>): number => {
      const sorted = [...list].sort((a, b) => a.startMs - b.startMs)
      let total = 0
      let curStart = sorted[0].startMs
      let curEnd = sorted[0].endMs
      for (const item of sorted.slice(1)) {
        if (item.startMs > curEnd) {
          total += curEnd - curStart
          curStart = item.startMs
          curEnd = item.endMs
        } else if (item.endMs > curEnd) curEnd = item.endMs
      }
      return (total + (curEnd - curStart)) / 1000
    }
    const before = unionSeconds(items)
    const after = unionSeconds(trimEnvelopeIntervals(items))
    assert.equal(after, before)
  })

  it("no recorta duplicados exactos ni intervalos sin contenidos", () => {
    const a = iv("09:00:00", "10:00:00")
    const dup = { ...a }
    const b = iv("11:00:00", "11:30:00")
    assert.equal(trimEnvelopeIntervals([a, dup, b]).length, 3)
  })

  it("es idempotente", () => {
    const items = [...carlaChain(), iv("11:48:29", "14:01:38")]
    const once = trimEnvelopeIntervals(items)
    const twice = trimEnvelopeIntervals(once)
    assert.deepEqual(
      twice.map((p) => [p.startMs, p.endMs]),
      once.map((p) => [p.startMs, p.endMs]),
    )
  })
})

describe("buildNetGaps con envolventes", () => {
  it("caso Carla: la fila abierta que contiene 30 tareas no emite bache", () => {
    const items = [
      ...carlaChain(),
      { ...iv("11:48:29", "14:01:38"), key: "cf7a2630" },
      { ...iv("13:00:28", "14:01:46"), key: "cf7a2630" },
    ]
    const net = buildNetGaps(items, { thresholdSeconds: 600 })
    assert.equal(net.counted.length, 0, "no hay bache: trabajó todo el rango")
    assert.equal(net.totalSeconds, 0)
  })

  it("el tramo NO cubierto del contenedor sigue contando como bache real", () => {
    // Envolvente 10:00→12:00 con 6 tareas de 5 min adentro (10:00→10:30):
    // 10:30→12:00 queda sin trabajo → 90 min de bache, no 120.
    const children = Array.from({ length: 6 }, (_, i) => {
      const from = at("10:00:00") + i * 300_000
      return { startMs: from, endMs: from + 300_000 }
    })
    const net = buildNetGaps([iv("10:00:00", "12:00:00"), ...children], { thresholdSeconds: 600 })
    assert.equal(net.counted.length, 1)
    // 90 min brutos − 15 del break 11:00–11:15 (sin gracia) = 75.
    assert.equal(Math.round(net.counted[0].seconds / 60), 75)
    assert.equal(net.counted[0].fromMs, at("10:30:00"))
  })

  it("sin envolventes el comportamiento no cambia", () => {
    const items = [iv("09:00:00", "09:05:00"), iv("09:40:00", "09:45:00")]
    const net = buildNetGaps(items, { thresholdSeconds: 600 })
    assert.equal(net.counted.length, 1)
    assert.equal(Math.round(net.counted[0].seconds / 60), 35)
  })
})
