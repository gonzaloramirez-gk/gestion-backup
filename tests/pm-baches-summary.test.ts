/**
 * Paridad del dashboard PM con la capa canónica de baches (2026-09-25).
 *
 * El dashboard `/pm` deriva su KPI, ranking y insights de
 * `buildPmBacheSummary`, la proyección pura del MISMO agregado que consumen
 * `/pm/seguimiento/baches` y `/members/baches` (`BacheCelulaGroup[]` de
 * `loadBachesOverview`). Estos tests fijan, sin BD, que:
 *
 * - el KPI es `round(Σ netSeconds / 60)` — el número del supervisor;
 * - el piso ≥10′ se aplica al RESIDUO de cada ventana justificada (una ventana
 *   de 25′ justificada 16′ deja 9′ < 10′ → NO cuenta);
 * - el justificado se atribuye POR VENTANA (dos ventanas con justificaciones
 *   distintas no se suman antes de restar);
 * - el exceso entra al neto (bache + exceso pendiente);
 * - el ranking general ordena por neto y corta en 10.
 *
 * Puro: node:test sin base de datos.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
  summarizeBacheTotals,
  bacheMinutes,
} from "@/lib/domain/bache-summary"
import type {
  BacheCelulaGroup,
  BacheExcessPeriod,
  BachePersonEntry,
  BacheTaskEntry,
} from "@/lib/services/baches-overview"
import { buildPmBacheSummary } from "@/lib/services/pm-dashboard"

type SeedBache = {
  date: string
  from: string
  to: string
  seconds: number
  justified?: boolean
  justifiedSeconds?: number
}

/** Tarea canónica con los totales derivados por la MISMA capa compartida. */
function makeTask(input: {
  taskId: string
  taskTitle: string
  baches: SeedBache[]
  excessByPeriod?: BacheExcessPeriod[]
}): BacheTaskEntry {
  const excessByPeriod = input.excessByPeriod ?? []
  const totals = summarizeBacheTotals({
    baches: input.baches,
    excessByPeriod,
    justifiedExcessSeconds: excessByPeriod.reduce((sum, bucket) => sum + bucket.justifiedSeconds, 0),
  })
  return {
    taskId: input.taskId,
    taskTitle: input.taskTitle,
    totalSeconds: totals.bacheSeconds + totals.excessSeconds,
    bacheCount: totals.bacheCount,
    justifiedSeconds: totals.justifiedSeconds,
    justifiedCount: totals.justifiedCount,
    partialCount: totals.partialCount,
    excessSeconds: totals.excessSeconds,
    justifiedExcessSeconds: totals.justifiedExcessSeconds,
    excessByPeriod,
    netSeconds: totals.netSeconds,
    netCount: totals.netCount,
    baches: input.baches.map((bache) => ({
      date: bache.date,
      from: bache.from,
      to: bache.to,
      seconds: bache.seconds,
      justified: bache.justified ?? false,
      justificationMotive: null,
      ...(bache.justifiedSeconds !== undefined ? { justifiedSeconds: bache.justifiedSeconds } : null),
    })),
    switches: [],
    switchCount: 0,
    switchSeconds: 0,
  }
}

function makePerson(input: { key: string; displayName: string; tasks: BacheTaskEntry[] }): BachePersonEntry {
  const netSeconds = input.tasks.reduce((sum, task) => sum + task.netSeconds, 0)
  return {
    key: input.key,
    displayName: input.displayName,
    totalSeconds: input.tasks.reduce((sum, task) => sum + task.totalSeconds, 0),
    bacheCount: input.tasks.reduce((sum, task) => sum + task.bacheCount, 0),
    justifiedSeconds: input.tasks.reduce((sum, task) => sum + task.justifiedSeconds, 0),
    justifiedCount: input.tasks.reduce((sum, task) => sum + task.justifiedCount, 0),
    partialCount: input.tasks.reduce((sum, task) => sum + task.partialCount, 0),
    excessSeconds: input.tasks.reduce((sum, task) => sum + task.excessSeconds, 0),
    justifiedExcessSeconds: input.tasks.reduce((sum, task) => sum + task.justifiedExcessSeconds, 0),
    netSeconds,
    netCount: input.tasks.reduce((sum, task) => sum + task.netCount, 0),
    switchCount: 0,
    switchSeconds: 0,
    tasks: input.tasks,
  }
}

function makeGroup(celula: string | null, persons: BachePersonEntry[]): BacheCelulaGroup {
  return {
    celula,
    totalSeconds: persons.reduce((sum, person) => sum + person.totalSeconds, 0),
    bacheCount: persons.reduce((sum, person) => sum + person.bacheCount, 0),
    justifiedSeconds: persons.reduce((sum, person) => sum + person.justifiedSeconds, 0),
    justifiedCount: persons.reduce((sum, person) => sum + person.justifiedCount, 0),
    partialCount: persons.reduce((sum, person) => sum + person.partialCount, 0),
    excessSeconds: persons.reduce((sum, person) => sum + person.excessSeconds, 0),
    justifiedExcessSeconds: persons.reduce((sum, person) => sum + person.justifiedExcessSeconds, 0),
    netSeconds: persons.reduce((sum, person) => sum + person.netSeconds, 0),
    netCount: persons.reduce((sum, person) => sum + person.netCount, 0),
    switchCount: 0,
    switchSeconds: 0,
    persons,
  }
}

const MEMBER_BY_KEY = new Map<string, string>([
  ["person-ana", "member-ana"],
  ["member:member-sin-link", "member-sin-link"],
])

describe("buildPmBacheSummary — el KPI es el número canónico", () => {
  it("bachesMinutos = round(Σ netSeconds / 60), idéntico al supervisor", () => {
    const groups = [
      makeGroup("M6", [
        makePerson({
          key: "person-ana",
          displayName: "Ana Perez",
          tasks: [
            makeTask({
              taskId: "t1",
              taskTitle: "Planilla A",
              // 40′ pendientes + 30′ pendientes = 70′ netos.
              baches: [
                { date: "2026-09-16", from: "09:00", to: "09:40", seconds: 2400 },
                { date: "2026-09-16", from: "10:00", to: "10:30", seconds: 1800 },
              ],
            }),
          ],
        }),
      ]),
    ]

    const summary = buildPmBacheSummary(groups, new Map(), MEMBER_BY_KEY)

    const expected = bacheMinutes(groups.reduce((sum, group) => sum + group.netSeconds, 0))
    assert.equal(summary.bachesMinutos, expected)
    assert.equal(summary.bachesMinutos, 70)
    assert.equal(summary.gapInsights[0]?.totalMinutes, 70)
  })
})

describe("buildPmBacheSummary — piso ≥10′ al residuo justificado", () => {
  it("ventana 25′ justificada 16′ → residuo 9′ no cuenta (net 0, no 9′)", () => {
    const groups = [
      makeGroup("M6", [
        makePerson({
          key: "person-ana",
          displayName: "Ana Perez",
          tasks: [
            makeTask({
              taskId: "t1",
              taskTitle: "Planilla A",
              baches: [
                {
                  date: "2026-09-16",
                  from: "09:00",
                  to: "09:25",
                  seconds: 25 * 60,
                  justified: true,
                  justifiedSeconds: 16 * 60,
                },
              ],
            }),
          ],
        }),
      ]),
    ]

    const summary = buildPmBacheSummary(groups, new Map(), MEMBER_BY_KEY)
    const leader = summary.gapInsights[0]?.leaders[0]

    assert.equal(summary.bachesMinutos, 0, "el residuo de 9′ queda por debajo del piso")
    assert.equal(leader?.minutes, 25, "crudo intacto")
    assert.equal(leader?.justifiedMinutes, 16)
    assert.equal(leader?.unjustifiedMinutes, 0, "no 9′ (split por agregado)")
    assert.equal(summary.topBaches[0]?.unjustifiedMinutes, 0)
  })

  it("ventana 25′ justificada 10′ → residuo 15′ ≥ 10′ SÍ cuenta", () => {
    const groups = [
      makeGroup("M6", [
        makePerson({
          key: "person-ana",
          displayName: "Ana Perez",
          tasks: [
            makeTask({
              taskId: "t1",
              taskTitle: "Planilla A",
              baches: [
                {
                  date: "2026-09-16",
                  from: "09:00",
                  to: "09:25",
                  seconds: 25 * 60,
                  justified: true,
                  justifiedSeconds: 10 * 60,
                },
              ],
            }),
          ],
        }),
      ]),
    ]

    const summary = buildPmBacheSummary(groups, new Map(), MEMBER_BY_KEY)
    assert.equal(summary.bachesMinutos, 15)
    assert.equal(summary.gapInsights[0]?.leaders[0]?.unjustifiedMinutes, 15)
  })
})

describe("buildPmBacheSummary — justificado por ventana, no por agregado", () => {
  it("dos ventanas con justificaciones distintas: el clamp es por ventana", () => {
    const groups = [
      makeGroup("M6", [
        makePerson({
          key: "person-ana",
          displayName: "Ana Perez",
          tasks: [
            makeTask({
              taskId: "t1",
              taskTitle: "Planilla A",
              baches: [
                // 25′ con 30′ pedidos → se capea a 25′ (residuo 0).
                { date: "2026-09-16", from: "09:00", to: "09:25", seconds: 25 * 60, justified: true, justifiedSeconds: 30 * 60 },
                // 25′ con 10′ → residuo 15′.
                { date: "2026-09-16", from: "10:00", to: "10:25", seconds: 25 * 60, justified: true, justifiedSeconds: 10 * 60 },
              ],
            }),
          ],
        }),
      ]),
    ]

    const summary = buildPmBacheSummary(groups, new Map(), MEMBER_BY_KEY)
    // Por ventana: 15′. Por agregado (50′ − 40′ = 10′) daría 10′.
    assert.equal(summary.bachesMinutos, 15)
    assert.equal(summary.gapInsights[0]?.leaders[0]?.justifiedMinutes, 35)
  })
})

describe("buildPmBacheSummary — el exceso entra al neto", () => {
  it("ventana sub-10′ sin baches: el exceso pendiente suma al KPI", () => {
    const groups = [
      makeGroup("M6", [
        makePerson({
          key: "person-ana",
          displayName: "Ana Perez",
          tasks: [
            makeTask({
              taskId: "t1",
              taskTitle: "Planilla A",
              baches: [],
              excessByPeriod: [{ date: "2026-09-16", period: "morning", seconds: 30 * 60, justifiedSeconds: 0 }],
            }),
          ],
        }),
      ]),
    ]

    const summary = buildPmBacheSummary(groups, new Map(), MEMBER_BY_KEY)
    assert.equal(summary.bachesMinutos, 30)
  })
})

describe("buildPmBacheSummary — ranking y mapeo de identidad", () => {
  it("top 10 por neto desc; sheets usa memberId, supabase usa personId", () => {
    const baches = Array.from({ length: 12 }, (_, index) => ({
      date: `2026-09-${String(index + 1).padStart(2, "0")}`,
      from: "09:00",
      to: "09:00",
      // Netos decrecientes: 22, 21, …, 11 minutos (todos ≥ piso de 10′).
      seconds: (22 - index) * 60,
    }))
    const groups = [
      makeGroup("M6", [
        makePerson({
          key: "person-ana",
          displayName: "Ana Perez",
          tasks: [makeTask({ taskId: "planilla", taskTitle: "Planilla A", baches })],
        }),
        makePerson({
          key: "person-juan",
          displayName: "Juan Perez",
          tasks: [
            makeTask({
              taskId: "supabase:sch-1",
              taskTitle: "Plataforma",
              baches: [{ date: "2026-09-01", from: "09:00", to: "09:18", seconds: 18 * 60 }],
            }),
          ],
        }),
      ]),
    ]

    const summary = buildPmBacheSummary(groups, new Map(), MEMBER_BY_KEY)

    assert.equal(summary.topBaches.length, 10, "corta en 10")
    for (let i = 1; i < summary.topBaches.length; i++) {
      assert.ok(
        summary.topBaches[i - 1]!.unjustifiedMinutes >= summary.topBaches[i]!.unjustifiedMinutes,
        "ordenado por neto desc",
      )
    }
    const sheetsRow = summary.topBaches.find((row) => row.taskId === "planilla")
    assert.equal(sheetsRow?.memberId, "member-ana")
    assert.equal(sheetsRow?.personId, undefined)
    const supaRow = summary.topBaches.find((row) => row.taskId === "supabase:sch-1")
    assert.equal(supaRow?.memberId, "")
    assert.equal(supaRow?.personId, "person-juan")
  })
})

describe("top de baches: el exceso justificado no cuenta como pendiente (2026-11-18)", () => {
  it("Alejo Ferrari: 105' de inactividad con 13' reales sin justificar", () => {
    const date = "2026-11-18"
    const task = makeTask({
      taskId: "planilla-alejo",
      taskTitle: "Search New Selection Legacy",
      baches: [{ date, from: "15:53", to: "16:23", seconds: 13 * 60 }],
      excessByPeriod: [
        { date, period: "morning", seconds: 51 * 60, justifiedSeconds: 51 * 60 },
        { date, period: "afternoon", seconds: 41 * 60, justifiedSeconds: 41 * 60 },
      ],
    })
    const groups = [
      makeGroup("Celula 4", [
        makePerson({ key: "person-alejo", displayName: "Alejo Ferrari", tasks: [task] }),
      ]),
    ]
    const summary = buildPmBacheSummary(
      groups,
      new Map(),
      new Map([["person-alejo", "member-alejo"]]),
    )
    const row = summary.topBaches[0]
    assert.ok(row)
    // El bug mostraba 105' (bache + exceso) como "sin justificar" porque el
    // exceso justificado se pasaba en 0 al neto del día.
    assert.equal(row.minutes, 105, "inactividad total del día")
    assert.equal(row.unjustifiedMinutes, 13, "solo el bache sin justificar")
    assert.equal(row.justifiedMinutes, 92, "las dos ventanas de exceso justificadas")
  })
})
