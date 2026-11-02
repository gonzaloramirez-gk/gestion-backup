/**
 * Gráfico de área por iniciativa — franjas horarias del turno (2026-09).
 *
 * Reglas cubiertas:
 * - Franjas exactas de 30 minutos, incluidas las parciales (09:15–10 de 45′ y
 *   17–17:05 de 5′).
 * - Conteo por INICIO: una tarea pertenece a la franja donde arranca.
 * - Métrica: promedio de tareas por usuario activo del scope (denominador =
 *   usuarios con >= 1 tarea ese día), promediado por los días con movimiento,
 *   redondeado hacia arriba al entero siguiente (Math.ceil).
 * - Multi-día: cada día aporta su propio cociente.
 * - yMax FIJO: máximo sobre TODOS los scopes redondeado a múltiplo de 5 (min 5).
 * - Usuario sin tareas: 0 en todas las franjas, pero presente en la serie.
 *
 * Harness: node:test puro; el render usa `renderToStaticMarkup`.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import {
  INITIATIVE_HOURLY_BUCKETS,
  buildInitiativeHourlyTasks,
  initiativeHourlyBucketIndex,
  type HourlyMemberInput,
} from "@/lib/domain/initiative-hourly-tasks"
import {
  InitiativeHourlyChart,
  defaultHourlySelection,
  hourlyChartRows,
  hourlyChartSeries,
  hourlyComboGroups,
  hourlyOptionLabel,
  hourlySelectionLabel,
  hourlySelectionValues,
  parseHourlySelection,
} from "@/components/feature/seguimiento/initiative-hourly-chart"

const DAY = "2026-09-16"
const H = 3600
const M = 60

function at(hour: number, minute: number, second = 0): number {
  return hour * H + minute * M + second
}

function tasks(entries: ReadonlyArray<[string, number]>): Array<{ date: string; atSec: number }> {
  return entries.map(([date, atSec]) => ({ date, atSec }))
}

describe("initiative-hourly-tasks — franjas del turno", () => {
  it("definición exacta de las 16 franjas de 30′ y sus minutos disponibles", () => {
    assert.deepEqual(
      INITIATIVE_HOURLY_BUCKETS.map((bucket) => bucket.label),
      [
        "09:15–10",
        "10–10:30",
        "10:30–11",
        "11–11:30",
        "11:30–12",
        "12–12:30",
        "12:30–13",
        "13–13:30",
        "13:30–14",
        "14–14:30",
        "14:30–15",
        "15–15:30",
        "15:30–16",
        "16–16:30",
        "16:30–17",
        "17–17:05",
      ],
    )
    assert.equal(INITIATIVE_HOURLY_BUCKETS.length, 16)
    assert.deepEqual(
      INITIATIVE_HOURLY_BUCKETS.map((bucket) => bucket.minutes),
      [45, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 5],
    )
  })

  it("cada inicio cae en su franja (incluidas las parciales y los bordes :00/:30)", () => {
    assert.equal(initiativeHourlyBucketIndex(at(9, 14, 59)), -1)
    assert.equal(initiativeHourlyBucketIndex(at(9, 15)), 0)
    assert.equal(initiativeHourlyBucketIndex(at(9, 59, 59)), 0)
    assert.equal(initiativeHourlyBucketIndex(at(10, 0)), 1)
    assert.equal(initiativeHourlyBucketIndex(at(10, 29, 59)), 1)
    // Borde exacto: 10:30 ya es 10:30–11, no 10–10:30.
    assert.equal(initiativeHourlyBucketIndex(at(10, 30)), 2)
    assert.equal(initiativeHourlyBucketIndex(at(10, 59, 59)), 2)
    assert.equal(initiativeHourlyBucketIndex(at(11, 0)), 3)
    assert.equal(initiativeHourlyBucketIndex(at(11, 30)), 4)
    assert.equal(initiativeHourlyBucketIndex(at(16, 29, 59)), 13)
    assert.equal(initiativeHourlyBucketIndex(at(16, 30)), 14)
    assert.equal(initiativeHourlyBucketIndex(at(16, 59, 59)), 14)
    assert.equal(initiativeHourlyBucketIndex(at(17, 0)), 15)
    assert.equal(initiativeHourlyBucketIndex(at(17, 4, 59)), 15)
    assert.equal(initiativeHourlyBucketIndex(at(17, 5)), -1)
    assert.equal(initiativeHourlyBucketIndex(at(23, 0)), -1)
  })
})

describe("initiative-hourly-tasks — métrica por usuario activo", () => {
  const members: HourlyMemberInput[] = [
    {
      memberId: "a",
      displayName: "Ana",
      celula: "C1",
      tasks: tasks([
        [DAY, at(10, 5)],
        [DAY, at(10, 40)],
      ]),
    },
    {
      memberId: "b",
      displayName: "Bruno",
      celula: "C1",
      tasks: tasks([[DAY, at(11, 30)]]),
    },
    {
      memberId: "c",
      displayName: "Carla",
      celula: "C2",
      tasks: [],
    },
  ]

  it("patrón exacto en un solo día (45' / franjas parciales)", () => {
    const hourly = buildInitiativeHourlyTasks(members, [DAY])
    assert.equal(hourly.buckets[0].minutes, 45)
    // Ana: 10:05 → 10–10:30, 10:40 → 10:30–11; Bruno: 11:30 → 11:30–12
    // (borde inclusivo). Denominador = 2 activos.
    assert.equal(hourly.iniciativa[0], 0)
    assert.equal(hourly.iniciativa[1], 1)
    assert.equal(hourly.iniciativa[2], 1)
    assert.equal(hourly.iniciativa[3], 0)
    assert.equal(hourly.iniciativa[4], 1)
    // Un solo día con movimiento => /1.
    assert.equal(hourly.iniciativa.length, 16)
    assert.equal(hourly.iniciativa[15], 0)
  })

  it("una tarea cuenta por su INICIO (10:00 ya es 10–10:30, no 09:15–10)", () => {
    const hourly = buildInitiativeHourlyTasks(
      [{ memberId: "a", displayName: "Ana", tasks: tasks([[DAY, at(10, 0)]]) }],
      [DAY],
    )
    assert.equal(hourly.iniciativa[0], 0)
    assert.equal(hourly.iniciativa[1], 1)
  })

  it("usuario sin tareas: 0 en todas las franjas pero presente en la serie", () => {
    const hourly = buildInitiativeHourlyTasks(members, [DAY])
    const carla = hourly.usuarios.find((user) => user.memberId === "c")
    assert.ok(carla, "la usuaria sin tareas sigue en la lista")
    assert.deepEqual(carla?.values, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
    // No cuenta como usuario activo del día: el denominador son Ana y Bruno.
    // El promedio crudo 0.5 se redondea hacia arriba (ceil) a 1.
    assert.equal(hourly.iniciativa[1], 1)
  })

  it("series por célula: agrega solo a los miembros de esa célula", () => {
    const hourly = buildInitiativeHourlyTasks(members, [DAY])
    const c1 = hourly.celulas.find((entry) => entry.celula === "C1")
    assert.ok(c1)
    // Ana (10:05 → 10–10:30, 10:40 → 10:30–11) sobre los 2 activos de C1;
    // en 11:30–12 suma Bruno (1) → crudo 0.5 en cada una, ceil a 1.
    assert.equal(c1?.values[1], 1)
    assert.equal(c1?.values[2], 1)
    assert.equal(c1?.values[4], 1)
    assert.deepEqual(
      hourly.celulas.map((entry) => entry.celula),
      ["C1", "C2"],
    )
    const c2 = hourly.celulas.find((entry) => entry.celula === "C2")
    assert.equal(c2?.values[1], 0)
  })

  it("multi-día: promedia los cocientes de los días con movimiento", () => {
    const multi: HourlyMemberInput[] = [
      {
        memberId: "a",
        displayName: "Ana",
        celula: "C1",
        tasks: tasks([
          ["2026-09-16", at(10, 5)],
          ["2026-09-17", at(10, 10)],
        ]),
      },
      {
        memberId: "b",
        displayName: "Bruno",
        celula: "C1",
        tasks: tasks([["2026-09-16", at(10, 20)]]),
      },
    ]
    const hourly = buildInitiativeHourlyTasks(multi, ["2026-09-16", "2026-09-17"])
    // Día 1: 2/2 = 1; día 2: 1/1 = 1 → (1 + 1) / 2 = 1.
    assert.equal(hourly.iniciativa[1], 1)
    const ana = hourly.usuarios.find((user) => user.memberId === "a")
    // Ana: día 1 = 1/1, día 2 = 1/1 → 1.
    assert.equal(ana?.values[1], 1)
  })

  it("los días sin movimiento del scope no bajan el promedio", () => {
    const hourly = buildInitiativeHourlyTasks(
      [{ memberId: "a", displayName: "Ana", tasks: tasks([["2026-09-16", at(10, 5)]]) }],
      ["2026-09-16", "2026-09-17", "2026-09-18"],
    )
    assert.equal(hourly.iniciativa[1], 1)
  })

  it("los promedios fraccionarios se redondean hacia arriba (ceil, nunca decimales)", () => {
    // 3 activos, 1 sola tarea en 10–10:30 → crudo 1/3 ≈ 0.33 → ceil 1.
    // Con Math.round daría 0: este caso distingue ceil de round.
    const hourly = buildInitiativeHourlyTasks(
      [
        { memberId: "a", displayName: "Ana", celula: "C1", tasks: tasks([[DAY, at(10, 5)]]) },
        { memberId: "b", displayName: "Bruno", celula: "C1", tasks: tasks([[DAY, at(11, 0)]]) },
        { memberId: "c", displayName: "Carla", celula: "C1", tasks: tasks([[DAY, at(14, 0)]]) },
      ],
      [DAY],
    )
    assert.equal(hourly.iniciativa[1], 1)
    // Todas las series son enteras (incluido el 0, que queda en 0).
    for (const values of [
      hourly.iniciativa,
      ...hourly.celulas.map((entry) => entry.values),
      ...hourly.usuarios.map((entry) => entry.values),
    ]) {
      for (const value of values) {
        assert.ok(Number.isInteger(value), `valor entero, recibido ${value}`)
      }
    }
    assert.equal(hourly.iniciativa[0], 0)
  })

  it("el entero exacto no se redondea de más (2.0 queda 2)", () => {
    const hourly = buildInitiativeHourlyTasks(
      [{ memberId: "a", displayName: "Ana", tasks: tasks([[DAY, at(10, 5)], [DAY, at(10, 6)]]) }],
      [DAY],
    )
    assert.equal(hourly.iniciativa[1], 2)
  })
})

describe("initiative-hourly-tasks — eje Y fijo", () => {
  it("yMax = máximo sobre TODOS los scopes redondeado a múltiplo de 5 (mínimo 5)", () => {
    const members: HourlyMemberInput[] = [
      {
        memberId: "a",
        displayName: "Ana",
        celula: "C1",
        // 6 tareas en 10–10:30 y 3 en 11–11:30: el usuario es el máximo scope.
        tasks: tasks([
          [DAY, at(10, 1)],
          [DAY, at(10, 2)],
          [DAY, at(10, 3)],
          [DAY, at(10, 4)],
          [DAY, at(10, 5)],
          [DAY, at(10, 6)],
          [DAY, at(11, 1)],
          [DAY, at(11, 2)],
          [DAY, at(11, 3)],
        ]),
      },
      { memberId: "b", displayName: "Bruno", celula: "C2", tasks: tasks([[DAY, at(10, 30)]]) },
    ]
    const hourly = buildInitiativeHourlyTasks(members, [DAY])
    // Ana: 10–10:30 = 6, 11–11:30 = 3 → máximo 6 → yMax 10. (Bruno cae en
    // 10:30–11 por el borde inclusivo y no mueve el máximo.)
    const allValues = [
      ...hourly.iniciativa,
      ...hourly.celulas.flatMap((entry) => entry.values),
      ...hourly.usuarios.flatMap((entry) => entry.values),
    ]
    const max = Math.max(...allValues)
    assert.equal(max, 6)
    assert.equal(hourly.yMax, 10)
    assert.equal(hourly.yMax % 5, 0)
    assert.ok(hourly.yMax >= max, "yMax cubre todos los scopes")
  })

  it("sin movimiento el piso es 5 (nunca 0)", () => {
    const hourly = buildInitiativeHourlyTasks(
      [{ memberId: "a", displayName: "Ana", tasks: [] }],
      [DAY],
    )
    assert.equal(hourly.yMax, 5)
    assert.deepEqual(hourly.iniciativa, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
  })

  it("yMax se calcula sobre los valores ya redondeados (cubre el máximo ceil)", () => {
    // 3 activos, 1 tarea en 10–10:30 → iniciativa ceil 1; el yMax sigue el
    // piso 5 pero cubre el máximo entero y es múltiplo de 5.
    const hourly = buildInitiativeHourlyTasks(
      [
        { memberId: "a", displayName: "Ana", celula: "C1", tasks: tasks([[DAY, at(10, 5)]]) },
        { memberId: "b", displayName: "Bruno", celula: "C1", tasks: tasks([[DAY, at(11, 0)]]) },
        { memberId: "c", displayName: "Carla", celula: "C1", tasks: tasks([[DAY, at(14, 0)]]) },
      ],
      [DAY],
    )
    const allValues = [
      ...hourly.iniciativa,
      ...hourly.celulas.flatMap((entry) => entry.values),
      ...hourly.usuarios.flatMap((entry) => entry.values),
    ]
    for (const value of allValues) {
      assert.ok(Number.isInteger(value), `valor entero, recibido ${value}`)
    }
    const max = Math.max(...allValues)
    assert.equal(max, 1)
    assert.equal(hourly.yMax, Math.max(5, Math.ceil(max / 5) * 5))
    assert.equal(hourly.yMax, 5)
    assert.ok(hourly.yMax >= max, "yMax cubre todos los scopes")
  })
})

describe("initiative-hourly-chart — selector y series", () => {
  function fixture() {
    return buildInitiativeHourlyTasks(
      [
        {
          memberId: "a",
          displayName: "Ana",
          celula: "C1",
          tasks: tasks([
            [DAY, at(10, 5)],
            [DAY, at(10, 40)],
          ]),
        },
        { memberId: "b", displayName: "Bruno", celula: "C2", tasks: tasks([[DAY, at(11, 30)]]) },
      ],
      [DAY],
    )
  }

  it("arranca en la célula en vista si está en los datos; si no, la primera", () => {
    const hourly = fixture()
    assert.deepEqual(defaultHourlySelection(hourly, "C2"), { kind: "celula", celula: "C2" })
    assert.deepEqual(defaultHourlySelection(hourly, "ZZ"), { kind: "celula", celula: "C1" })
    assert.deepEqual(defaultHourlySelection(hourly, null), { kind: "celula", celula: "C1" })
  })

  it("parsea/etiqueta la selección y resuelve sus valores", () => {
    const hourly = fixture()
    const selected = parseHourlySelection(hourly, "member:a")
    assert.deepEqual(selected, { kind: "member", memberId: "a" })
    assert.equal(parseHourlySelection(hourly, "member:nope"), null)
    assert.equal(hourlySelectionLabel(hourly, { kind: "celula", celula: "C1" }), "Célula C1")
    assert.equal(hourlySelectionLabel(hourly, { kind: "member", memberId: "b" }), "Usuario Bruno")
    assert.deepEqual(hourlySelectionValues(hourly, { kind: "member", memberId: "a" }), [
      0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ])
  })

  it("filas del chart: franja + iniciativa + selección", () => {
    const hourly = fixture()
    const rows = hourlyChartRows(hourly, { kind: "celula", celula: "C1" })
    assert.equal(rows.length, 16)
    // C1 = Ana sola (10:05 → 10–10:30, 10:40 → 10:30–11): 1 en cada franja.
    // La iniciativa promedia 1/2 = 0.5 crudo → ceil a 1.
    assert.deepEqual(rows[1], { franja: "10–10:30", iniciativa: 1, seleccion: 1 })
    assert.deepEqual(rows[2], { franja: "10:30–11", iniciativa: 1, seleccion: 1 })
    // Bruno (C2) cae en 11:30–12: la iniciativa promedia, C1 queda en 0.
    assert.deepEqual(rows[4], { franja: "11:30–12", iniciativa: 1, seleccion: 0 })
  })

  it("las 2 series: promedio iniciativa + la selección", () => {
    const hourly = fixture()
    assert.deepEqual(hourlyChartSeries(hourly, { kind: "celula", celula: "C2" }), [
      { key: "iniciativa", label: "Promedio iniciativa" },
      { key: "seleccion", label: "Célula C2" },
    ])
    assert.equal(hourlyChartSeries(hourly, { kind: "member", memberId: "a" })[1].label, "Usuario Ana")
  })

  it("render: título, selector y la selección etiquetada", () => {
    const hourly = fixture()
    const html = renderToStaticMarkup(createElement(InitiativeHourlyChart, { hourly, celula: "C2" }))
    assert.match(html, /Tareas por franja horaria/, "título")
    assert.match(html, /Comparar célula o usuario/, "selector (aria-label del trigger)")
    // El trigger muestra el label de la selección (no la clave). El buscador
    // interno vive dentro del popup, que es client-only (no aparece en SSR).
    assert.match(html, /Célula C2/, "selección etiquetada")
  })

  it("grupos del combobox: Células + Usuarios con claves serializadas", () => {
    const hourly = fixture()
    assert.deepEqual(hourlyComboGroups(hourly), [
      { value: "Células", items: ["celula:C1", "celula:C2"] },
      { value: "Usuarios", items: ["member:a", "member:b"] },
    ])
    assert.equal(hourlyOptionLabel(hourly, "celula:C1"), "Célula C1")
    assert.equal(hourlyOptionLabel(hourly, "member:b"), "Bruno")
  })

  it("Shipping (hideCelulaBreakdown): sin grupo Células y arranca en un usuario", () => {
    const hourly = fixture()
    // Grupos: solo Usuarios.
    assert.deepEqual(hourlyComboGroups(hourly, { includeCelulas: false }), [
      { value: "Usuarios", items: ["member:a", "member:b"] },
    ])
    // Selección inicial: primer usuario, nunca una célula.
    assert.deepEqual(defaultHourlySelection(hourly, "C2", { includeCelulas: false }), {
      kind: "member",
      memberId: "a",
    })
    // Default (sin la opción) conserva la célula en vista.
    assert.deepEqual(defaultHourlySelection(hourly, "C2"), { kind: "celula", celula: "C2" })

    // Render: el selector cambia de copy y no ofrece células.
    const html = renderToStaticMarkup(
      createElement(InitiativeHourlyChart, { hourly, celula: null, hideCelulaBreakdown: true }),
    )
    assert.match(html, /Comparar usuario/, "aria-label del trigger sin célula")
    assert.match(html, /Usuario Ana/, "selección etiquetada como usuario")
  })
})
