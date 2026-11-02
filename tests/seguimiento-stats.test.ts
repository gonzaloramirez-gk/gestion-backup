/**
 * Seguimiento — agregaciones puras (lib/domain/seguimiento.ts).
 *
 * Sin DB: deduplicación de intentos, cálculo de baches (con clamp),
 * agregación por miembro y ranking peor-primero con ceros.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"

import {
  aggregateMemberDeliveries,
  dedupeDeliveries,
  parseDurationSeconds,
  rankMembers,
  sortRankedByTasksDesc,
  sumGaps,
  toInterval,
} from "@/lib/domain/seguimiento"

describe("parseDurationSeconds — la RPC trae STRING numérico", () => {
  it("parsea strings numéricos y pasa números", () => {
    assert.equal(parseDurationSeconds("246.586120"), 246.58612)
    assert.equal(parseDurationSeconds(189.2), 189.2)
  })

  it("devuelve 0 ante basura o negativos", () => {
    assert.equal(parseDurationSeconds("no-num"), 0)
    assert.equal(parseDurationSeconds(""), 0)
    assert.equal(parseDurationSeconds(null), 0)
    assert.equal(parseDurationSeconds(undefined), 0)
    assert.equal(parseDurationSeconds("-5"), 0)
    assert.equal(parseDurationSeconds(Number.NaN), 0)
  })
})

describe("dedupeDeliveries — por task gana mayor attempt, desempate mayor submitted_at", () => {
  const base = { duration_seconds: 100, task_id: "t1" }

  it("conserva el intento mayor", () => {
    const rows = [
      { ...base, submitted_at: "2026-10-09T12:10:00.000Z", attempt_number: 1 },
      { ...base, submitted_at: "2026-10-09T12:12:00.000Z", attempt_number: 2 },
    ]
    const unique = dedupeDeliveries(rows)
    assert.equal(unique.length, 1)
    assert.equal(unique[0].attempt_number, 2)
  })

  it("a igual attempt desempata por mayor submitted_at", () => {
    const rows = [
      { ...base, submitted_at: "2026-10-09T12:12:00.000Z", attempt_number: 1 },
      { ...base, submitted_at: "2026-10-09T12:10:00.000Z", attempt_number: 1 },
    ]
    const unique = dedupeDeliveries(rows)
    assert.equal(unique.length, 1)
    assert.equal(unique[0].submitted_at, "2026-10-09T12:12:00.000Z")
  })

  it("con formatos mixtos desempata por tiempo real, no por string", () => {
    // "2026-09-03 16:08:48…+00" es POSTERIOR a "2026-09-03T16:08:47…Z" en
    // tiempo pero ANTERIOR como string (" " < "T"): comparar strings elige
    // la fila vieja.
    const rows = [
      { ...base, submitted_at: "2026-09-03 16:08:48.729734+00", attempt_number: 1 },
      { ...base, submitted_at: "2026-09-03T16:08:47.000Z", attempt_number: 1 },
    ]
    const unique = dedupeDeliveries(rows)
    assert.equal(unique.length, 1)
    assert.equal(unique[0].submitted_at, "2026-09-03 16:08:48.729734+00")
  })

  it("no mezcla task_ids distintos", () => {
    const rows = [
      { ...base, task_id: "t1", submitted_at: "2026-10-09T12:10:00.000Z", attempt_number: 1 },
      { ...base, task_id: "t2", submitted_at: "2026-10-09T12:11:00.000Z", attempt_number: 1 },
    ]
    assert.equal(dedupeDeliveries(rows).length, 2)
  })
})

describe("sumGaps — inicio_{n+1} − fin_n, clamp de negativos a 0", () => {
  it("suma gaps positivos ordenando por inicio", () => {
    const intervals = [
      { startMs: 1_000, endMs: 2_000 },
      // Desordenado a propósito: el orden lo pone la función.
      { startMs: 5_000, endMs: 6_000 },
      { startMs: 3_000, endMs: 4_000 },
    ]
    // gaps: (3-2) + (5-4) = 2 s.
    assert.equal(sumGaps(intervals), 2)
  })

  it("clampea overlaps a 0 (nunca resta)", () => {
    const intervals = [
      { startMs: 1_000, endMs: 5_000 },
      { startMs: 3_000, endMs: 4_000 },
    ]
    assert.equal(sumGaps(intervals), 0)
  })

  it("toInterval deriva inicio = submitted_at − duration", () => {
    const interval = toInterval("2026-10-09T12:10:00.000Z", 200)
    assert.ok(interval)
    assert.equal(interval.endMs - interval.startMs, 200_000)
    assert.equal(toInterval("basura", 10), null)
  })

  it("waterfill: intervalos anidados no generan bache fantasma", () => {
    // [1,10] contiene [2,3] y [4,5]: con fin_{n-1} el gap 4−3 = 1 era
    // fantasma; con cursor = max fin visto el gap real es 0.
    assert.equal(
      sumGaps([
        { startMs: 1_000, endMs: 10_000 },
        { startMs: 2_000, endMs: 3_000 },
        { startMs: 4_000, endMs: 5_000 },
      ]),
      0,
    )
  })

  it("waterfill: el gap se mide desde el máximo fin visto", () => {
    // [1,5],[2,10],[12,13] → gap 12−10 = 2 s (no 12−5).
    assert.equal(
      sumGaps([
        { startMs: 1_000, endMs: 5_000 },
        { startMs: 2_000, endMs: 10_000 },
        { startMs: 12_000, endMs: 13_000 },
      ]),
      2,
    )
  })
})

describe("aggregateMemberDeliveries — por (art_date, schema_id, miembro)", () => {
  it("deduplica intentos: tareas DISTINCT, promedio sobre ganadoras, reintentos = filas − distintas", () => {
    const rows = [
      { task_id: "t1", submitted_at: "2026-10-09T12:14:06.000Z", duration_seconds: 246.58612, attempt_number: 1 },
      { task_id: "t1", submitted_at: "2026-10-09T12:20:00.000Z", duration_seconds: 189.2, attempt_number: 2 },
      { task_id: "t2", submitted_at: "2026-10-09T12:45:00.000Z", duration_seconds: 320.5, attempt_number: 1 },
    ]
    const stats = aggregateMemberDeliveries(rows)
    assert.equal(stats.tareas, 2)
    assert.equal(stats.reintentos, 1)
    assert.ok(Math.abs((stats.promedio ?? 0) - (189.2 + 320.5) / 2) < 1e-9)
    assert.equal(stats.ultima, "2026-10-09T12:45:00.000Z")
  })

  it("suma baches intradía entre tareas con pausas fijas (fin → inicio siguiente)", () => {
    const rows = [
      { task_id: "t1", submitted_at: "2026-10-09T12:10:00.000Z", duration_seconds: 200, attempt_number: 1 },
      { task_id: "t2", submitted_at: "2026-10-09T18:40:00.000Z", duration_seconds: 150, attempt_number: 1 },
    ]
    const stats = aggregateMemberDeliveries(rows)
    // fin1 = 12:10:00Z (09:10 ART), inicio2 = 18:40:00Z − 150 s = 18:37:30Z
    // (15:37:30 ART) → gap bruto 6 h 27 m 30 s (23250 s), del cual NO son bache
    // los 70 min de almuerzo (12:55–14:05) + 15 min de break fijo (11:00–11:15)
    // → 18150 s.
    assert.equal(stats.baches, 6 * 3600 + 27 * 60 + 30 - 70 * 60 - 15 * 60)
  })

  it("sin entregas devuelve ceros y ultima null", () => {
    assert.deepEqual(aggregateMemberDeliveries([]), {
      tareas: 0,
      promedio: null,
      baches: 0,
      reintentos: 0,
      ultima: null,
    })
  })

  it("ultima se calcula sobre unique válidos en ms (no filas crudas ni strings)", () => {
    // t1 tiene 2 intentos (gana el segundo, el de las 16:08:50 en formato
    // ` …+00`); t2 es anterior pero en formato `T…Z` (mayor como string:
    // "T" > " "). El MAX en ms elige t1; por strings elegiría t2.
    const stats = aggregateMemberDeliveries([
      { task_id: "t1", submitted_at: "2026-09-03T16:08:47.000Z", duration_seconds: 100, attempt_number: 1 },
      { task_id: "t1", submitted_at: "2026-09-03 16:08:50.000000+00", duration_seconds: 100, attempt_number: 2 },
      { task_id: "t2", submitted_at: "2026-09-03T16:08:48.000Z", duration_seconds: 100, attempt_number: 1 },
    ])
    assert.equal(stats.tareas, 2)
    assert.equal(stats.ultima, "2026-09-03 16:08:50.000000+00")
  })

  it("filas con fecha inválida se ignoran en agregación", () => {
    const stats = aggregateMemberDeliveries([
      { task_id: "t1", submitted_at: "basura", duration_seconds: 100, attempt_number: 1 },
      { task_id: "t2", submitted_at: "2026-10-09T12:10:00.000Z", duration_seconds: 100, attempt_number: 1 },
    ])
    assert.equal(stats.ultima, "2026-10-09T12:10:00.000Z")
    assert.equal(stats.baches, 0)
    const noneValid = aggregateMemberDeliveries([
      { task_id: "t1", submitted_at: "basura", duration_seconds: 100, attempt_number: 1 },
    ])
    assert.equal(noneValid.ultima, null)
  })
})

describe("rankMembers — peor-primero, ceros primeros con flag", () => {
  it("ordena: cero → menos tareas → promedio más lento → más bache", () => {
    const ranked = rankMembers([
      { key: "rapido", stats: { tareas: 5, promedio: 100, baches: 60, reintentos: 0, ultima: "x" } },
      { key: "cero", stats: { tareas: 0, promedio: null, baches: 0, reintentos: 0, ultima: null } },
      { key: "lento", stats: { tareas: 2, promedio: 400, baches: 10, reintentos: 0, ultima: "x" } },
      { key: "pocas", stats: { tareas: 1, promedio: 50, baches: 5, reintentos: 0, ultima: "x" } },
      { key: "bache", stats: { tareas: 2, promedio: 400, baches: 999, reintentos: 0, ultima: "x" } },
    ])
    assert.deepEqual(
      ranked.map((r) => r.key),
      ["cero", "pocas", "bache", "lento", "rapido"],
    )
    assert.equal(ranked[0].sinEntregas, true)
    assert.equal(ranked[1].sinEntregas, false)
  })
})

describe("sortRankedByTasksDesc — leaderboard (Shipping): mayor a menor tareas", () => {
  it("ordena por tareas desc y empata alfabético", () => {
    const sorted = sortRankedByTasksDesc([
      { key: "b", stats: { tareas: 3, displayName: "Bruno" } },
      { key: "a", stats: { tareas: 7, displayName: "Ana" } },
      { key: "c", stats: { tareas: 3, displayName: "Carla" } },
      { key: "z", stats: { tareas: 0, displayName: "Zoe" } },
    ])
    assert.deepEqual(
      sorted.map((r) => r.key),
      ["a", "b", "c", "z"],
    )
    // No muta el array original.
    const original = [{ key: "x", stats: { tareas: 1, displayName: "X" } }]
    const copy = [...original]
    sortRankedByTasksDesc(original)
    assert.deepEqual(original, copy)
  })
})
