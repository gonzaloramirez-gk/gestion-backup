/**
 * Regresión: el modal de seguimiento contaba DOS self-baches "En tarea" para
 * una misma sesión de plataforma cuando la RPC emite dos `task_id` con el
 * MISMO arranque derivado (`submitted_at − duration_seconds`), artefacto
 * upstream documentado en `docs/architecture.md` (2026-10-15).
 *
 * Caso real (snapshot de producción 2026-10-22, iniciativa M6
 * `5c4394e4-558e-4460-98aa-47c4ae6f1fbb`, Maximiliano Ferrioli):
 * `14:47→15:07` y `15:07→15:23` aparecían duplicados porque
 * `buildSingleModalGaps` armaba los intervalos desde las filas crudas, sin el
 * colapso canónico que ya usan el server y `toTaskViews`.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { buildSingleModalGaps } from "@/components/feature/seguimiento/member-dialog"
import type { InitiativeDeliveryRow } from "@/lib/db/schema"

const DAY = "2026-10-22"
const SCHEMA = "5c4394e4-558e-4460-98aa-47c4ae6f1fbb"
const USER = "ext_maferrio"

function delivery(overrides: {
  task_id: string
  submitted_at: string
  duration_seconds: number
}): InitiativeDeliveryRow {
  return {
    event_id: 0,
    schema_id: SCHEMA,
    rpc_user_id: "f5cb5cbd-382e-413b-a077-71242792b55b",
    rpc_username: USER,
    rpc_full_name: "Maximiliano Ferrioli",
    task_type: "(sin tipo)",
    art_date: DAY,
    attempt_number: 1,
    team_owner: null,
    bu: null,
    track: null,
    activity: null,
    initiative_name: "M6 Plataforma",
    ...overrides,
  } as unknown as InitiativeDeliveryRow
}

/** Los cuatro eventos reales del snapshot (dos pares duplicados). */
function realPairs(): InitiativeDeliveryRow[] {
  return [
    delivery({
      task_id: "2d635c3c-4ed8-4ff3-aaa6-77f174dea561",
      submitted_at: "2026-10-22T18:07:37.405121+00:00",
      duration_seconds: 1213,
    }),
    delivery({
      task_id: "80ee79b9-b025-42e5-a67c-09e4f1aa42cc",
      submitted_at: "2026-10-22T18:07:40.033909+00:00",
      duration_seconds: 1216,
    }),
    delivery({
      task_id: "181a2e32-d085-480e-b083-b8da139d003d",
      submitted_at: "2026-10-22T18:23:02.535070+00:00",
      duration_seconds: 922,
    }),
    delivery({
      task_id: "55362794-4881-48d4-be4a-f36bda275eb2",
      submitted_at: "2026-10-22T18:23:19.685474+00:00",
      duration_seconds: 940,
    }),
  ]
}

describe("modal de seguimiento — sesiones con el mismo arranque", () => {
  it("cuenta UNA vez cada sesión duplicada por la plataforma", () => {
    const result = buildSingleModalGaps(realPairs(), DAY, [], [], [])

    assert.equal(result.gaps.length, 2, "dos sesiones reales, no cuatro filas")
    assert.deepEqual(
      result.gaps.map((gap) => `${gap.from}→${gap.to}`),
      ["14:47→15:07", "15:07→15:23"],
    )
    assert.deepEqual(
      result.gaps.map((gap) => gap.kind),
      ["self", "self"],
    )
    // Sobrevive el tramo entre submits de cada par (no la envolvente).
    assert.equal(Math.round(result.totals.totalNetSeconds), 2136)
    assert.equal(result.totals.count, 2)
    assert.equal(new Set(result.gaps.map((gap) => gap.key)).size, 2, "sin claves duplicadas")
  })

  it("misma ventana visible: dos task_id paralelos se muestran una sola vez", () => {
    // Regla 2026-11-20 (pedido del usuario): dos filas que truncan al MISMO
    // HH:MM de inicio y fin son UNA card. Antes se listaban dos veces y el
    // total del día sumaba el mismo tramo dos veces (Mayra Tabare 2026-11-17).
    const result = buildSingleModalGaps(
      [
        delivery({
          task_id: "t1",
          submitted_at: "2026-10-22T13:20:00.000Z",
          duration_seconds: 1200,
        }),
        delivery({
          task_id: "t2",
          submitted_at: "2026-10-22T13:20:10.000Z",
          duration_seconds: 1200,
        }),
      ],
      DAY,
      [],
      [],
      [],
    )

    assert.equal(result.gaps.length, 1)
  })

  it("una tarea batch con submits internos regulares no lista baches", () => {
    // Caso real 2026-11-12 (ext_macabero): una tarea abierta una sola vez con
    // un resultado cada ~2 min. El envelope de 12 min no es "En tarea".
    const startMs = Date.parse("2026-11-12T15:06:18.000Z")
    const rows = [2, 4, 6, 8, 10, 12].map((minutes, index) =>
      delivery({
        task_id: `batch-${index}`,
        submitted_at: new Date(startMs + minutes * 60_000).toISOString(),
        duration_seconds: minutes * 60,
      }),
    )

    const result = buildSingleModalGaps(rows, DAY, [], [], [])

    assert.equal(result.gaps.length, 0)
    assert.equal(result.totals.totalNetSeconds, 0)
  })
})
