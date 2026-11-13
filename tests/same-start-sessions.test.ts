/**
 * Colapso de sesiones con el MISMO arranque derivado (2026-10-15).
 *
 * Caso canónico (reporte del usuario, iniciativa 5c4394e4): la RPC de
 * plataforma emite DOS task_id para UNA sesión de trabajo; la duración de cada
 * fila se mide desde el MISMO arranque S = submitted_at − duration_seconds
 * (durB − durA = delta exacto de submits). Sin colapso, buildNetGaps emite dos
 * self "En tarea" superpuestos (11 min + 18 min sobre una sesión real de
 * 17,6) = el "doble bache" reportado.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
  SAME_START_SESSION_EPSILON_MS,
  aggregateMemberDeliveries,
  buildNetGaps,
  collapseSameStartSessions,
  dedupeDeliveries,
  toInterval,
  type DeliveryLike,
} from "@/lib/domain/seguimiento"

const SCHEMA = "5c4394e4-558e-4460-98aa-47c4ae6f1fbb"

function delivery(overrides: Partial<DeliveryLike> & Pick<DeliveryLike, "task_id" | "submitted_at">): DeliveryLike {
  return {
    duration_seconds: 300,
    attempt_number: 1,
    schema_id: SCHEMA,
    rpc_username: "ext_reynoale",
    ...overrides,
  }
}

// El par REAL del reporte (2026-10-15, ext_reynoale): Δstart = 66ms,
// durB − durA = 386s = delta exacto entre submits (09:51:19 → 09:57:45 ART).
const PAIR_A = delivery({
  task_id: "88a6e265-640b-482a-8ed8-71a80b6f8f41",
  submitted_at: "2026-10-15T12:51:19.000Z",
  duration_seconds: 672,
})
const PAIR_B = delivery({
  task_id: "079e6858-5841-44eb-8ea1-e4465541289a",
  submitted_at: "2026-10-15T12:57:45.066Z",
  duration_seconds: 1058,
})

function intervalsOf(rows: DeliveryLike[]): Array<{ startMs: number; endMs: number; sessionSubmitsMs?: readonly number[] }> {
  const out: Array<{ startMs: number; endMs: number; sessionSubmitsMs?: readonly number[] }> = []
  for (const row of rows) {
    const interval = toInterval(row.submitted_at, row.duration_seconds, row.session_submits_ms)
    if (interval) out.push(interval)
  }
  return out
}

describe("collapseSameStartSessions (doble bache 2026-10-15)", () => {
  it("reproduce el reporte: sin colapso hay DOS self; con colapso, UNO de 672s", () => {
    // Control: el artefacto crudo duplica el self "En tarea" (el bug reportado).
    const raw = buildNetGaps(intervalsOf([PAIR_A, PAIR_B]), { thresholdSeconds: 600 })
    assert.equal(raw.counted.filter((gap) => gap.kind === "self").length, 2)

    const collapsed = collapseSameStartSessions([PAIR_A, PAIR_B])
    assert.equal(collapsed.length, 1)
    assert.equal(collapsed[0].task_id, PAIR_B.task_id)
    const net = buildNetGaps(intervalsOf(collapsed), { thresholdSeconds: 600 })
    const selves = net.counted.filter((gap) => gap.kind === "self")
    assert.equal(selves.length, 1)
    // La sesión se evalúa por el tramo entre submits: el silencio hasta el
    // primer submit (672 s), no la envolvente completa (1058 s).
    assert.equal(Math.round(selves[0].seconds), 672)
  })

  it("dedupeDeliveries lo aplica DESPUÉS del dedupe por (schema_id, task_id)", () => {
    const deduped = dedupeDeliveries([PAIR_A, PAIR_B])
    assert.equal(deduped.length, 1)
    assert.equal(deduped[0].task_id, PAIR_B.task_id)
    // El dedupe de intentos de una MISMA tarea no cambia (gana el mayor attempt).
    const attempts = dedupeDeliveries([
      delivery({ task_id: "t1", attempt_number: 1, submitted_at: "2026-10-15T12:00:00Z", duration_seconds: 100 }),
      delivery({ task_id: "t1", attempt_number: 2, submitted_at: "2026-10-15T12:00:30Z", duration_seconds: 101 }),
    ])
    assert.equal(attempts.length, 1)
    assert.equal(attempts[0].attempt_number, 2)
  })

  it(`no colapsa arranques separados por más de ${SAME_START_SESSION_EPSILON_MS}ms`, () => {
    const later = delivery({ task_id: "t2", submitted_at: "2026-10-15T12:51:22.000Z", duration_seconds: 672 })
    assert.equal(collapseSameStartSessions([PAIR_A, later]).length, 2)
  })

  it("no colapsa entre schemas distintos (rotación) ni entre usuarios distintos", () => {
    const otherSchema = delivery({ ...PAIR_B, task_id: "t3", schema_id: "otro-schema" })
    assert.equal(collapseSameStartSessions([PAIR_A, otherSchema]).length, 2)
    const otherUser = delivery({ ...PAIR_B, task_id: "t4", rpc_username: "otra.persona" })
    assert.equal(collapseSameStartSessions([PAIR_A, otherUser]).length, 2)
  })

  it("filas sin username, sin schema o sheets:* nunca colapsan", () => {
    const noUser = delivery({ ...PAIR_B, task_id: "t5", rpc_username: null })
    assert.equal(collapseSameStartSessions([PAIR_A, noUser]).length, 2)
    const legacy = delivery({ ...PAIR_B, task_id: "t6", schema_id: null })
    assert.equal(collapseSameStartSessions([PAIR_A, legacy]).length, 2)
    const sheets = delivery({ ...PAIR_B, task_id: "t7", schema_id: "sheets:m6" })
    assert.equal(collapseSameStartSessions([PAIR_A, sheets]).length, 2)
  })

  it("un clúster de 3+ conserva la de mayor submitted_at y es idempotente", () => {
    const r1 = delivery({ task_id: "c1", submitted_at: "2026-10-15T12:00:00.000Z", duration_seconds: 100 })
    const r2 = delivery({ task_id: "c2", submitted_at: "2026-10-15T12:00:01.000Z", duration_seconds: 101 })
    const r3 = delivery({ task_id: "c3", submitted_at: "2026-10-15T12:00:02.000Z", duration_seconds: 102 })
    const collapsed = collapseSameStartSessions([r1, r2, r3])
    assert.equal(collapsed.length, 1)
    assert.equal(collapsed[0].task_id, "c3")
    assert.equal(collapseSameStartSessions(collapsed).length, 1)
  })

  it("una tarea BATCH con submits internos regulares no es 'En tarea'", () => {
    // Caso real 2026-11-12 (ext_macabero): la tarea se abrió una vez y entregó
    // un resultado cada ~2 min. Sin los checkpoints, el envelope de 12 min
    // quedaba como un self falso.
    const startMs = Date.parse("2026-11-12T15:06:18.000Z")
    const rows = [2, 4, 6, 8, 10, 12].map((minutes, index) =>
      delivery({
        task_id: `batch-${index}`,
        submitted_at: new Date(startMs + minutes * 60_000).toISOString(),
        duration_seconds: minutes * 60,
      }),
    )
    const collapsed = dedupeDeliveries(rows)
    assert.equal(collapsed.length, 1)
    assert.deepEqual(collapsed[0].session_submits_ms, [
      startMs + 2 * 60_000,
      startMs + 4 * 60_000,
      startMs + 6 * 60_000,
      startMs + 8 * 60_000,
      startMs + 10 * 60_000,
      startMs + 12 * 60_000,
    ])
    const net = buildNetGaps(intervalsOf(collapsed), { thresholdSeconds: 600 })
    assert.equal(net.counted.filter((gap) => gap.kind === "self").length, 0)
    assert.equal(net.totalSeconds, 0)
  })

  it("un silencio >=10 min dentro de la sesión sigue contando como bache", () => {
    const startMs = Date.parse("2026-11-12T15:00:00.000Z")
    const rows = [2, 4, 16].map((minutes, index) =>
      delivery({
        task_id: `silent-${index}`,
        submitted_at: new Date(startMs + minutes * 60_000).toISOString(),
        duration_seconds: minutes * 60,
      }),
    )
    const net = buildNetGaps(intervalsOf(dedupeDeliveries(rows)), { thresholdSeconds: 600 })
    const selves = net.counted.filter((gap) => gap.kind === "self")
    assert.equal(selves.length, 1)
    // El tramo silencioso real (4′ → 16′), no la envolvente completa.
    assert.equal(selves[0].seconds, 12 * 60)
  })

  it("los totales cuentan una tarea batch por tarea, no una por sesión", () => {
    const startMs = Date.parse("2026-11-13T12:24:35.000Z")
    const rows = [1, 2, 3].map((minutes, index) =>
      delivery({
        task_id: `total-${index}`,
        submitted_at: new Date(startMs + minutes * 60_000).toISOString(),
        duration_seconds: minutes * 60,
      }),
    )
    const stats = aggregateMemberDeliveries(rows)
    assert.equal(stats.tareas, 3)
    assert.equal(stats.reintentos, 0)
  })
})
