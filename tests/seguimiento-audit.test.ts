/**
 * Auditoría adversarial del branch feat/supabase-gaps-perf — regresiones de
 * los bugs reales encontrados en revisión:
 *
 * - dedupeKey sin separador: (schema "ab", task "c") y (schema "a", task
 *   "bc") concatenaban al mismo `"abc"` y colapsaban dos trabajos distintos
 *   en uno (ahora la clave es el par serializado).
 * - splitGapByLunch cruzando medianoche ART: el rango en segundos-del-día
 *   quedaba invertido (fromSec > toSec), los segundos daban negativo y el
 *   hueco DESAPARECÍA del timeline (pero seguía contado en el agregado).
 * - Merge de pills por nombre normalizado: dos iniciativas DISTINTAS que
 *   normalizan igual ("Módulo 6" vs "Modulo 6") se pisaban con `set` y una
 *   desaparecía de la lista (ahora mergeInitiativeNames desambigua por id).
 * - Detector multi-célula con preload compartido: misma notificación por
 *   célula, watermark por memberId (sin colisiones entre células) e
 *   idempotencia en la segunda corrida.
 *
 * Patrón tests/seguimiento-range.test.ts (node:test + temp-file libsql por
 * test vía tests/helpers/db.ts para lo que toca DB; dominio puro directo).
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import {
  buildDayTimeline,
  dedupeDeliveries,
  mergeInitiativeNames,
  normalizeInitiativeName,
  splitGapByWindows,
  toInterval,
} from "@/lib/domain/seguimiento"
import { upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { detectSupabaseLongGaps } from "@/lib/services/seguimiento"
import { todayISO } from "@/lib/domain/date"
import { resetDb, testDb } from "./helpers/db"

function delivery(taskId: string, schemaId: string | null, submittedAt: string) {
  return {
    task_id: taskId,
    submitted_at: submittedAt,
    duration_seconds: 60,
    attempt_number: 1,
    schema_id: schemaId,
    initiative_name: null,
  }
}

describe("dedupeKey — el par (schema, task) nunca concatena crudo", () => {
  it('("ab","c") y ("a","bc") son dos tareas distintas', () => {
    const rows = [
      delivery("c", "ab", "2026-10-09T12:00:00.000Z"),
      delivery("bc", "a", "2026-10-09T12:05:00.000Z"),
    ]
    assert.equal(dedupeDeliveries(rows).length, 2)
  })

  it("mismo par sí deduplica (mayor attempt gana)", () => {
    const rows = [
      { ...delivery("t1", "s1", "2026-10-09T12:00:00.000Z"), attempt_number: 1 },
      { ...delivery("t1", "s1", "2026-10-09T12:05:00.000Z"), attempt_number: 2 },
    ]
    const unique = dedupeDeliveries(rows)
    assert.equal(unique.length, 1)
    assert.equal(unique[0].attempt_number, 2)
  })
})

describe("corte de jornada 17:30 — el motor cierra a las 17:30", () => {
  it("23:49 ART queda fuera del motor; 00:19 del día siguiente sí entra", () => {
    // 02:50Z = 23:50 ART (09/10) → fuera de la ventana 00:00–17:30.
    // 03:20Z = 00:20 ART (10/10) → dentro de la ventana del 10/10.
    const timeline = buildDayTimeline([
      delivery("t1", "s1", "2026-10-10T02:50:00.000Z"),
      delivery("t2", "s1", "2026-10-10T03:20:00.000Z"),
    ])
    assert.equal(timeline.intervals.length, 1)
    assert.equal(timeline.intervals[0].startIso, "2026-10-10T03:19:00.000Z")
    assert.equal(timeline.gaps.length, 0)
  })

  it("splitGapByWindows sigue reportando el tramo absoluto si el gap cruza medianoche", () => {
    // El guard del splitter se conserva (lo usan turnos fuera del motor).
    const from = Date.parse("2026-10-10T02:50:00.000Z")
    const to = Date.parse("2026-10-10T03:19:00.000Z")
    const { pieces } = splitGapByWindows(from, to)
    assert.equal(pieces.length, 1)
    assert.equal(pieces[0].seconds, 29 * 60)
  })
})

describe("tarea dejada abierta de un día para el otro — span cross-midnight ART", () => {
  it("toInterval descarta el inicio derivado cuando el span cruza la medianoche ART", () => {
    // 12:10Z = 09:10 ART del 10/10 con 16 h ⇒ inicio 17:10 ART del 09/10.
    assert.equal(toInterval("2026-10-10T12:10:00.000Z", 16 * 3600), null)
    // Mismo día ART ⇒ derivado intacto (regresión del caso sano).
    const endMs = new Date("2026-10-10T12:10:00.000Z").getTime()
    assert.deepEqual(toInterval("2026-10-10T12:10:00.000Z", 200), { startMs: endMs - 200_000, endMs })
  })

  it("una entrega overnight no aporta intervalo, trabajo ni self-bache", () => {
    const timeline = buildDayTimeline([
      { ...delivery("t-overnight", "s1", "2026-10-10T12:10:00.000Z"), duration_seconds: 16 * 3600 },
    ])
    assert.equal(timeline.intervals.length, 0)
    assert.equal(timeline.gaps.length, 0)
    assert.equal(timeline.totals.workSeconds, 0)
  })
})

describe("mergeInitiativeNames — colisiones de normalizado no pierden pills", () => {
  it("Sheets + Supabase del mismo nombre → UNA entrada sheets con schemaId", () => {
    const merged = mergeInitiativeNames(
      [{ id: "task-1", title: "Módulo 6", sortMs: 2 }],
      [{ schemaId: "schema-1", name: "Modulo 6", sortMs: 1 }],
    )
    assert.equal(merged.length, 1)
    assert.equal(merged[0].source, "sheets")
    assert.equal(merged[0].schemaId, "schema-1")
  })

  it('dos Sheets que normalizan igual ("Módulo 6" vs "Modulo 6") → 2 pills', () => {
    assert.equal(normalizeInitiativeName("Módulo  6"), normalizeInitiativeName("Modulo 6"))
    const merged = mergeInitiativeNames(
      [
        { id: "task-1", title: "Módulo 6", sortMs: 2 },
        { id: "task-2", title: "Modulo 6", sortMs: 1 },
      ],
      [],
    )
    assert.equal(merged.length, 2)
    assert.deepEqual(
      merged.map((m) => m.index).sort(),
      [0, 1],
    )
    assert.ok(merged[0].key !== merged[1].key)
  })

  it("dos Supabase con el mismo nombre → 2 pills con su schemaId", () => {
    const merged = mergeInitiativeNames(
      [],
      [
        { schemaId: "schema-1", name: "Init", sortMs: 1 },
        { schemaId: "schema-2", name: "Init", sortMs: 2 },
      ],
    )
    assert.equal(merged.length, 2)
    assert.deepEqual(
      merged.map((m) => m.schemaId).sort(),
      ["schema-1", "schema-2"],
    )
  })
})

describe("detectSupabaseLongGaps — multi-célula con preload compartido", () => {
  let db: Client
  const TODAY = todayISO()
  /** 12:00Z = 09:00 ART (fuera de la gracia de almuerzo). */
  const at = (hourUtc: number, minuteUtc = 0): string =>
    `${TODAY}T${String(hourUtc).padStart(2, "0")}:${String(minuteUtc).padStart(2, "0")}:00.000Z`

  beforeEach(async () => {
    await resetDb()
    db = await testDb()
    const now = new Date().toISOString()
    for (const [userId, email, celula] of [
      ["sup-a", "sup.a@grupokelsoft.com", "Celula A"],
      ["sup-b", "sup.b@grupokelsoft.com", "Celula B"],
    ] as const) {
      await db.execute({
        sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
        args: [userId, email, "hash", celula, now],
      })
    }
    for (const [canonical, display] of [
      ["juan.munoz", "Juan Muñoz"],
      ["ana.gomez", "Ana Gómez"],
    ] as const) {
      await db.execute({
        sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
        args: [canonical, canonical, display, now, `${canonical}@grupokelsoft.com`],
      })
    }
    for (const [memberId, userId, name, personId] of [
      ["m-juan", "sup-a", "Juan Muñoz", "juan.munoz"],
      ["m-ana", "sup-b", "Ana Gómez", "ana.gomez"],
    ] as const) {
      await db.execute({
        sql: `INSERT INTO members
              (id, user_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at, person_id)
              VALUES (?, ?, ?, '', '#0a84ff', 'active', ?, NULL, 30, NULL, ?, ?)`,
        args: [memberId, userId, name, now, now, personId],
      })
    }
    await upsertInitiative({ schemaId: "s1", name: "Init 1" })
  })

  let nextEventId = 1
  async function deliver(username: string, fullName: string, submittedAt: string): Promise<void> {
    await upsertDelivery({
      eventId: nextEventId++,
      schemaId: "s1",
      taskId: `t-${nextEventId}`,
      rpcUsername: username,
      rpcFullName: fullName,
      submittedAt,
      durationSeconds: 60,
    })
  }

  it("un bache por célula → notifica a cada supervisor + PM, keys por miembro, sin re-notificar", async () => {
    await deliver("juan.munoz", "Juan Muñoz", at(12))
    await deliver("juan.munoz", "Juan Muñoz", at(13))
    await deliver("ana.gomez", "Ana Gómez", at(12))
    await deliver("ana.gomez", "Ana Gómez", at(13))

    assert.equal(await detectSupabaseLongGaps(TODAY), 2)

    const result = await db.execute({
      sql: "SELECT recipient_user_id, recipient_role, unique_key FROM notifications ORDER BY created_at ASC",
    })
    const rows = result.rows as unknown as Array<{
      recipient_user_id: string | null
      recipient_role: string | null
      unique_key: string
    }>
    // 2 miembros × (supervisor de su célula + PM).
    assert.equal(rows.length, 4)
    assert.deepEqual(
      rows.map((r) => r.recipient_user_id ?? r.recipient_role).sort(),
      ["pm", "pm", "sup-a", "sup-b"],
    )
    // Watermark por miembro: sin colisiones entre células.
    const keys = rows.map((r) => r.unique_key)
    assert.equal(new Set(keys).size, 4)
    assert.ok(keys.some((k) => k.includes(":m-juan:")))
    assert.ok(keys.some((k) => k.includes(":m-ana:")))

    // Segunda corrida (mismas entregas) → idempotente.
    assert.equal(await detectSupabaseLongGaps(TODAY), 0)
    const recount = await db.execute({ sql: "SELECT COUNT(*) AS n FROM notifications" })
    assert.equal(Number((recount.rows[0] as unknown as { n: number }).n), 4)
  })
})
