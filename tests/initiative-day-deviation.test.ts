/**
 * Badges de desvío por usuario vs promedio del día (2026-09-24).
 *
 * Reglas cubiertas:
 * - `classifyDeviation` es pura: tareas por DEBAJO del promedio avisan
 *   (< 90% leve, < 70% grave); tiempo por tarea y bache por ENCIMA avisan
 *   (> 110% leve, > 150% grave). Hacer bien nunca avisa.
 * - Bordes exactos (90%/70%, 110%/150%) pertenecen al nivel inferior:
 *   solo el cruce estricto avisa (sin ruido por redondeo).
 * - Guard anti-falso-positivo (bug "Ritmo lento" con "2 min vs 2 min"): los
 *   tiempos solo avisan cuando el minuto MOSTRADO difiere del promedio
 *   (ritmo con floor de `formatDuration`, bache con round de
 *   `bacheMinutes`); mismo minuto → sin badge aunque el ratio cruce.
 *   Las tareas (conteos exactos) no llevan guard.
 * - Promedio 0/null (día vacío o sin tareas) → sin badges, nunca NaN/throw.
 * - `DeviationBadges` pinta badges solo cuando corresponde (null → nada).
 * - Supervisor y PM ven lo mismo: la vista no gatea por `readOnly` y ambas
 *   pages montan el MISMO reporte compartido.
 *
 * Harness: node:test puro (sin BD — el helper es puro y el componente
 * presentacional), mismo patrón que tests/initiative-day-header.test.ts.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import {
  classifyDeviation,
  hasDeviation,
} from "@/lib/domain/initiative-day-deviation"
import type { InitiativeDayHeader } from "@/lib/domain/initiative-day-header"
import { computeInitiativeDayHeader } from "@/lib/domain/initiative-day-header"
import { DeviationBadges } from "@/components/feature/seguimiento/deviation-badges"

function readSource(relativePath: string): string {
  return readFileSync(join(process.cwd(), relativePath), "utf8")
}

/** Header sintético: 10 tareas / 2 usuarios, 100 s por tarea, 300 s bache. */
function dayHeader(): InitiativeDayHeader {
  return {
    totalTareas: 10,
    usuarios: 2,
    avgTareasPorUsuario: 5,
    avgTareaSeconds: 100,
    avgBacheSeconds: 300,
  }
}

describe("initiative-day-deviation — clasificación de niveles", () => {
  it("en el promedio exacto no hay badges", () => {
    assert.deepEqual(classifyDeviation({ tareas: 5, promedio: 100, baches: 300 }, dayHeader()), {
      tasks: null,
      taskTime: null,
      bache: null,
    })
  })

  it("tareas: bordes 90%/70% (cruce estricto, el borde es del nivel inferior)", () => {
    const header = dayHeader() // promedio 5 tareas
    assert.equal(classifyDeviation({ tareas: 4.5, promedio: 100, baches: 300 }, header).tasks, null)
    assert.equal(classifyDeviation({ tareas: 4.49, promedio: 100, baches: 300 }, header).tasks, "mild")
    assert.equal(classifyDeviation({ tareas: 3.5, promedio: 100, baches: 300 }, header).tasks, "mild")
    assert.equal(classifyDeviation({ tareas: 3.49, promedio: 100, baches: 300 }, header).tasks, "severe")
    assert.equal(classifyDeviation({ tareas: 0, promedio: 100, baches: 300 }, header).tasks, "severe")
  })

  it("tareas por ENCIMA del promedio nunca avisan", () => {
    assert.equal(
      classifyDeviation({ tareas: 12, promedio: 100, baches: 300 }, dayHeader()).tasks,
      null,
    )
  })

  it("tiempo por tarea: bordes 110%/150% (diferencia real en minutos mostrados)", () => {
    // OJO: con el guard anti-falso-positivo (mismo minuto mostrado → null),
    // los bordes se prueban con promedio 600 s (10 min) para que el cruce del
    // umbral cambie el minuto en display (floor): 660 = 11 min vs 10.
    const header = { ...dayHeader(), avgTareaSeconds: 600 }
    assert.equal(classifyDeviation({ tareas: 5, promedio: 660, baches: 300 }, header).taskTime, null)
    assert.equal(classifyDeviation({ tareas: 5, promedio: 660.01, baches: 300 }, header).taskTime, "mild")
    assert.equal(classifyDeviation({ tareas: 5, promedio: 900, baches: 300 }, header).taskTime, "mild")
    assert.equal(classifyDeviation({ tareas: 5, promedio: 900.01, baches: 300 }, header).taskTime, "severe")
  })

  it("tiempo por tarea por DEBAJO del promedio (rápido) nunca avisa", () => {
    assert.equal(
      classifyDeviation({ tareas: 5, promedio: 40, baches: 300 }, dayHeader()).taskTime,
      null,
    )
  })

  it("bache: bordes 110%/150%", () => {
    const header = dayHeader() // promedio 300 s
    assert.equal(classifyDeviation({ tareas: 5, promedio: 100, baches: 330 }, header).bache, null)
    assert.equal(classifyDeviation({ tareas: 5, promedio: 100, baches: 330.01 }, header).bache, "mild")
    assert.equal(classifyDeviation({ tareas: 5, promedio: 100, baches: 450 }, header).bache, "mild")
    assert.equal(classifyDeviation({ tareas: 5, promedio: 100, baches: 450.01 }, header).bache, "severe")
  })

  it("bache por DEBAJO del promedio nunca avisa", () => {
    assert.equal(
      classifyDeviation({ tareas: 5, promedio: 100, baches: 0 }, dayHeader()).bache,
      null,
    )
  })

  it("mismo minuto mostrado → sin badge aunque el ratio exacto cruce (bug Ritmo lento 2 vs 2)", () => {
    // Caso reportado: badge "Ritmo lento" con tooltip "2 min por tarea vs
    // 2 min promedio". 125 s vs 115 s redondean al mismo minuto en display.
    assert.equal(
      classifyDeviation({ tareas: 5, promedio: 125, baches: 300 }, { ...dayHeader(), avgTareaSeconds: 115 }).taskTime,
      null,
    )
    // Falso positivo real: 179 s vs 150 s → ratio 119% (> 110%) pero floor
    // muestra "2 min vs 2 min" en ambos lados → sin badge.
    assert.equal(
      classifyDeviation({ tareas: 5, promedio: 179, baches: 300 }, { ...dayHeader(), avgTareaSeconds: 150 }).taskTime,
      null,
    )
    // Bache igual: 329 s vs 290 s → ratio 113% pero round muestra
    // "5 min vs 5 min" → sin badge.
    assert.equal(
      classifyDeviation({ tareas: 5, promedio: 100, baches: 329 }, { ...dayHeader(), avgBacheSeconds: 290 }).bache,
      null,
    )
  })

  it("minuto mostrado distinto + ratio sobre el umbral → el badge sigue (guard no tapa lo real)", () => {
    // 200 s vs 100 s: floor "3 min vs 1 min", ratio 200% → grave.
    assert.equal(
      classifyDeviation({ tareas: 5, promedio: 200, baches: 300 }, dayHeader()).taskTime,
      "severe",
    )
    // 400 s vs 290 s de bache: round "7 min vs 5 min", ratio 138% → leve.
    assert.equal(
      classifyDeviation({ tareas: 5, promedio: 100, baches: 400 }, { ...dayHeader(), avgBacheSeconds: 290 }).bache,
      "mild",
    )
  })

  it("promedio 0/null → sin badges, nunca NaN ni throw", () => {
    const empty = computeInitiativeDayHeader([])
    assert.deepEqual(classifyDeviation({ tareas: 0, promedio: null, baches: 0 }, empty), {
      tasks: null,
      taskTime: null,
      bache: null,
    })
    // Sin tareas en el día el tiempo promedio es null → sin badge de ritmo.
    const noTasks = computeInitiativeDayHeader([{ tareas: 0, promedio: null, baches: 120 }])
    assert.equal(
      classifyDeviation({ tareas: 0, promedio: null, baches: 120 }, noTasks).taskTime,
      null,
    )
    assert.equal(hasDeviation(classifyDeviation({ tareas: 5, promedio: 100, baches: 300 }, dayHeader())), false)
    assert.equal(
      hasDeviation(classifyDeviation({ tareas: 2, promedio: 100, baches: 300 }, dayHeader())),
      true,
    )
  })

  it("las 3 métricas se desvían a la vez (peor caso)", () => {
    assert.deepEqual(classifyDeviation({ tareas: 2, promedio: 200, baches: 600 }, dayHeader()), {
      tasks: "severe",
      taskTime: "severe",
      bache: "severe",
    })
  })
})

describe("deviation-badges — solo pinta cuando corresponde", () => {
  it("sin desvío no pinta nada", () => {
    const markup = renderToStaticMarkup(
      createElement(DeviationBadges, { flags: { tasks: null, taskTime: null, bache: null } }),
    )
    assert.equal(markup, "")
  })

  it("pinta un badge por métrica desviada, con el copy y el tono del nivel", () => {
    const markup = renderToStaticMarkup(
      createElement(DeviationBadges, {
        flags: { tasks: "mild", taskTime: "severe", bache: null },
      }),
    )
    assert.match(markup, /Pocas tareas/)
    assert.match(markup, /Ritmo muy lento/)
    assert.ok(!markup.includes("Bache"), "la métrica ok no pinta badge")
  })

  it("grave usa destructive, leve usa outline ámbar (tokens existentes)", () => {
    const severe = renderToStaticMarkup(
      createElement(DeviationBadges, { flags: { tasks: "severe", taskTime: null, bache: null } }),
    )
    assert.match(severe, /Muy pocas tareas/)
    const mild = renderToStaticMarkup(
      createElement(DeviationBadges, { flags: { tasks: null, taskTime: null, bache: "mild" } }),
    )
    assert.match(mild, /Bache alto/)
    assert.match(mild, /amber/)
  })
})

describe("deviation-badges — paridad supervisor↔PM", () => {
  it("la vista deriva los badges del header ya cargado (0 queries) sin gate de readOnly", () => {
    const source = readSource("components/feature/seguimiento/seguimiento-view.tsx")
    assert.match(source, /classifyDeviation\(row\.stats, header\)/, "deriva de lo ya cargado")
    const badgeAt = source.indexOf("<DeviationBadges")
    assert.ok(badgeAt > -1, "Focos pinta los badges")
    const badgeBlock = source.slice(badgeAt, source.indexOf("/>", badgeAt))
    assert.ok(!badgeBlock.includes("readOnly"), "los badges no se gatean por readOnly (PM ve lo mismo)")
  })

  it("supervisor y PM montan el MISMO reporte (badges idénticos por construcción)", () => {
    for (const page of ["app/seguimiento/page.tsx", "app/pm/seguimiento/page.tsx"]) {
      const source = readSource(page)
      assert.match(source, /SeguimientoReport|SeguimientoRangeReport/, `${page} monta el reporte compartido`)
    }
  })
})
