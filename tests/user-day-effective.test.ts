/**
 * Tiempo efectivo cross-iniciativa (migración 116) por el write path real.
 *
 * Cubre lo que los puros no pueden: que `upsertDeliveriesBatch` escriba las
 * columnas efectivas y, sobre todo, que una entrega NUEVA en una iniciativa
 * recalcule las filas de la OTRA iniciativa del mismo (persona, día).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"

import { query } from "@/lib/db/query"
import { upsertDeliveriesBatch, upsertInitiative } from "@/lib/db/repos/initiatives"
import { resetDb, testDb } from "./helpers/db"

beforeEach(async () => {
  await resetDb()
  await testDb()
  await upsertInitiative({ schemaId: A, name: "Alpha" })
  await upsertInitiative({ schemaId: B, name: "Beta" })
})

const DAY = "2026-10-20"
const A = "initiative-a"
const B = "initiative-b"

let eventId = 0

function delivery(schemaId: string, taskId: string, submittedAt: string, durationSeconds: number) {
  eventId += 1
  return {
    eventId,
    schemaId,
    taskId,
    rpcUsername: "ana",
    submittedAt,
    durationSeconds,
  }
}

type EffectiveRow = {
  scope_id: string
  union_seconds: number
  net_seconds: number
  effective_union_seconds: number | null
  effective_intervals_json: string | null
  net_effective_seconds: number | null
  net_effective_intervals_json: string | null
}

async function readRows(): Promise<EffectiveRow[]> {
  return query<EffectiveRow>(
    `SELECT scope_id, union_seconds, net_seconds, effective_union_seconds,
            effective_intervals_json, net_effective_seconds, net_effective_intervals_json
     FROM initiative_user_time_days
     WHERE art_date = ? AND source = 'supabase' AND user_key = 'ana'
     ORDER BY scope_id`,
    [DAY],
  )
}

describe("tiempo efectivo cross-iniciativa (116)", () => {
  it("recorta el inicio al fin de la última entrega de la persona y conserva el crudo", async () => {
    await upsertDeliveriesBatch([
      // B: 14:50–15:00 y 15:25–15:30 ART (18:00Z / 18:30Z).
      delivery(B, "tb1", `${DAY}T18:00:00.000Z`, 600),
      delivery(B, "tb2", `${DAY}T18:30:00.000Z`, 300),
      // A: tarea abierta 14:50–15:50 ART.
      delivery(A, "ta", `${DAY}T18:50:00.000Z`, 3600),
    ])

    const rows = await readRows()
    const a = rows.find((row) => row.scope_id === A)
    const b = rows.find((row) => row.scope_id === B)
    assert.equal(a?.union_seconds, 3600, "el crudo no se toca")
    assert.equal(a?.net_seconds, 3600)
    assert.equal(a?.net_effective_seconds, 2700, "A conserva 15:00–15:25 y 15:30–15:50")
    assert.equal(a?.effective_intervals_json, "[[54000,55500],[55800,57000]]")
    assert.equal(b?.net_effective_seconds, 900, "B conserva sus dos tramos")
  })

  it("una entrega nueva en B invalida y recalcula el efectivo de A", async () => {
    await upsertDeliveriesBatch([delivery(A, "ta", `${DAY}T18:50:00.000Z`, 3600)])
    let a = (await readRows()).find((row) => row.scope_id === A)
    assert.equal(a?.net_effective_seconds, 3600, "sin otras entregas, A conserva todo")

    await upsertDeliveriesBatch([
      delivery(B, "tb1", `${DAY}T18:00:00.000Z`, 600),
      delivery(B, "tb2", `${DAY}T18:30:00.000Z`, 300),
    ])
    a = (await readRows()).find((row) => row.scope_id === A)
    assert.equal(a?.net_effective_seconds, 2700, "la fila de A se recalculó al llegar B")
  })

  it("una entrega totalmente cubierta por otra iniciativa queda en 0, no en NULL", async () => {
    await upsertDeliveriesBatch([
      // Mismo fin (16:00): A 15:00–16:00 y B 15:20–16:00. Gana el tramo más
      // largo y B queda sin tiempo propio.
      delivery(A, "ta", `${DAY}T19:00:00.000Z`, 3600),
      delivery(B, "tb", `${DAY}T19:00:00.000Z`, 2400),
    ])
    const rows = await readRows()
    const b = rows.find((row) => row.scope_id === B)
    assert.equal(b?.net_effective_seconds, 0)
    assert.equal(b?.net_effective_intervals_json, "[]")
    assert.equal(b?.net_seconds, 2400, "el crudo sigue registrando la entrega")
  })
})
