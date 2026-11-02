/**
 * Motor puro de tiempos exclusivos (contrato IRM, S3/S4/S9) — casos de la
 * tabla de pruebas obligatorias del contrato con datos ficticios:
 * A→B→A, dos tareas simultáneas de A, A abierta + B, solape triple,
 * consecutivas sin hueco, hueco, reintento duplicado, alias doble,
 * justificación A/bache B, pendiente > atribuido y determinismo.
 * (Los casos de identidad/medianoche/paginación son de la capa servicio.)
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
  attributeExclusiveSegments,
  computeExcessRow,
  computeExclusiveDiscounts,
  mergeDaySegments,
  summarizeExclusiveUserDay,
} from "@/lib/domain/exclusive-times"

const HM = (h: number, m = 0): number => h * 3600 + m * 60

describe("tiempos exclusivos — atribución por día (contrato S3)", () => {
  it("A→B→A: tramos reales por iniciativa; no se toma el rango completo de A", () => {
    const result = attributeExclusiveSegments([
      {
        initiativeId: "plataforma:A",
        segments: [
          { start: HM(9), end: HM(10) },
          { start: HM(12), end: HM(14) },
        ],
      },
      { initiativeId: "plataforma:B", segments: [{ start: HM(10), end: HM(12) }] },
    ])
    assert.equal(result.attributedByInitiative.get("plataforma:A"), HM(3))
    assert.equal(result.attributedByInitiative.get("plataforma:B"), HM(2))
    assert.equal(result.sinAtribuirSeconds, 0)
    assert.equal(result.unionSeconds, HM(5))
  })

  it("dos tareas simultáneas de A: unión dentro de A, sin duplicación", () => {
    const result = attributeExclusiveSegments([
      {
        initiativeId: "plataforma:A",
        segments: [
          { start: HM(9), end: HM(10) },
          { start: HM(9, 30), end: HM(11) },
        ],
      },
    ])
    assert.equal(result.attributedByInitiative.get("plataforma:A"), HM(2))
    assert.equal(result.sinAtribuirSeconds, 0)
  })

  it("A abierta (tramo largo) mientras B: lo ambiguo va a sin atribuir, no a A", () => {
    const result = attributeExclusiveSegments([
      { initiativeId: "plataforma:A", segments: [{ start: HM(9), end: HM(13) }] },
      { initiativeId: "planilla:B", segments: [{ start: HM(10), end: HM(11) }] },
    ])
    assert.equal(result.attributedByInitiative.get("plataforma:A"), HM(3), "9-10 + 11-13")
    assert.equal(result.attributedByInitiative.get("planilla:B"), 0, "su ventana quedó tapada por A")
    assert.equal(result.sinAtribuirSeconds, HM(1), "el cruce no se asigna a ninguna")
    assert.equal(result.unionSeconds, HM(4))
  })

  it("solape triple: ningún segundo se atribuye dos veces ni se resta por fila", () => {
    const result = attributeExclusiveSegments([
      { initiativeId: "A", segments: [{ start: HM(9), end: HM(11) }] },
      { initiativeId: "B", segments: [{ start: HM(10), end: HM(12) }] },
      { initiativeId: "C", segments: [{ start: HM(10, 30), end: HM(11, 30) }] },
    ])
    assert.equal(result.attributedByInitiative.get("A"), HM(1), "9-10 exclusivo")
    assert.equal(result.attributedByInitiative.get("B"), HM(0, 30), "11:30-12 exclusivo")
    assert.equal(result.attributedByInitiative.get("C"), 0)
    assert.equal(result.sinAtribuirSeconds, HM(1, 30), "10-10:30 + 10:30-11 + 11-11:30")
    assert.equal(result.unionSeconds, HM(3))
  })

  it("tareas consecutivas sin hueco: el extremo compartido no genera doble conteo", () => {
    const result = attributeExclusiveSegments([
      { initiativeId: "A", segments: [{ start: HM(9), end: HM(10) }] },
      { initiativeId: "B", segments: [{ start: HM(10), end: HM(11) }] },
    ])
    assert.equal(result.attributedByInitiative.get("A"), HM(1))
    assert.equal(result.attributedByInitiative.get("B"), HM(1))
    assert.equal(result.sinAtribuirSeconds, 0)
  })

  it("hueco entre tareas: no es tiempo sin atribuir (nadie lo reclamó)", () => {
    const result = attributeExclusiveSegments([
      { initiativeId: "A", segments: [{ start: HM(9), end: HM(10) }] },
      { initiativeId: "B", segments: [{ start: HM(11), end: HM(12) }] },
    ])
    assert.equal(result.sinAtribuirSeconds, 0)
    assert.equal(result.unionSeconds, HM(2))
  })

  it("reintento/importación duplicada: mismo total que un único registro", () => {
    const once = attributeExclusiveSegments([
      { initiativeId: "A", segments: [{ start: HM(9), end: HM(10) }] },
    ])
    const duplicated = attributeExclusiveSegments([
      {
        initiativeId: "A",
        segments: [
          { start: HM(9), end: HM(10) },
          { start: HM(9), end: HM(10) },
        ],
      },
    ])
    assert.deepEqual(duplicated, once)
  })

  it("dos entries del mismo initiativeId (aliases consolidados): no se duplica", () => {
    const result = attributeExclusiveSegments([
      { initiativeId: "A", segments: [{ start: HM(9), end: HM(10) }] },
      { initiativeId: "A", segments: [{ start: HM(12), end: HM(13) }] },
    ])
    assert.equal(result.attributedByInitiative.get("A"), HM(2))
    assert.equal(result.sinAtribuirSeconds, 0)
  })

  it("determinismo: misma entrada ⇒ mismo resultado", () => {
    const input = [
      { initiativeId: "A", segments: [{ start: HM(9), end: HM(11) }] },
      { initiativeId: "B", segments: [{ start: HM(10), end: HM(12) }] },
    ]
    assert.deepEqual(attributeExclusiveSegments(input), attributeExclusiveSegments(input))
  })
})

describe("tiempos exclusivos — descuentos (contrato S4)", () => {
  it("justificación en A y bache en B: no se compensan entre iniciativas", () => {
    const rowA = computeExclusiveDiscounts({
      attributedSeconds: HM(4),
      bacheSeconds: HM(1),
      justWindowSeconds: HM(1),
      pendienteExcesoSeconds: 0,
    })
    const rowB = computeExclusiveDiscounts({
      attributedSeconds: HM(2),
      bacheSeconds: HM(1),
      justWindowSeconds: 0,
      pendienteExcesoSeconds: 0,
    })
    assert.equal(rowA.pendienteAplicadoSeconds, 0, "la justificación de A cubre el bache de A")
    assert.equal(rowB.pendienteAplicadoSeconds, HM(1), "B no recibe la justificación de A")
  })

  it("pendiente mayor que el tiempo atribuido: aplicado limitado + exceso de diagnóstico", () => {
    const discounts = computeExclusiveDiscounts({
      attributedSeconds: HM(1),
      bacheSeconds: HM(2),
      justWindowSeconds: 0,
      pendienteExcesoSeconds: 0,
    })
    assert.equal(discounts.pendienteCalculadoSeconds, HM(2))
    assert.equal(discounts.pendienteAplicadoSeconds, HM(1), "tope = atribuido")
    assert.equal(discounts.excesoNoAplicadoSeconds, HM(1))
    assert.equal(discounts.netoSegundos, 0)
  })

  it("neto = atribuido − aplicado con el bache canónico (bache − ventanas, clamp)", () => {
    const discounts = computeExclusiveDiscounts({
      attributedSeconds: HM(3),
      bacheSeconds: HM(1, 30),
      justWindowSeconds: 30 * 60,
      pendienteExcesoSeconds: 20 * 60,
    })
    assert.equal(discounts.pendienteCalculadoSeconds, HM(1, 20), "1h de bache + 20m de exceso")
    assert.equal(discounts.pendienteAplicadoSeconds, HM(1, 20))
    assert.equal(discounts.netoSegundos, HM(1, 40))
  })

  it("exceso por períodos: neteo canónico por bucket con justificado capeado", () => {
    const result = computeExcessRow({
      buckets: [
        { period: "morning", excessSeconds: 1000 },
        { period: "afternoon", excessSeconds: 500 },
      ],
      justExcessByPeriod: new Map([
        ["morning", 400],
        ["afternoon", 0],
      ]),
    })
    assert.equal(result.excesoBrutoSeconds, 1500)
    assert.equal(result.pendienteExcesoSeconds, 1100)

    const cubierto = computeExcessRow({
      buckets: [{ period: "morning", excessSeconds: 1000 }],
      justExcessByPeriod: new Map([["morning", 9999]]),
    })
    assert.equal(cubierto.pendienteExcesoSeconds, 0, "justificado capeado al bucket")
  })
})

describe("tiempos exclusivos — resumen usuario/día (contract S9)", () => {
  it("totales = Σ filas; sin atribuir y motivos explícitos", () => {
    const summary = summarizeExclusiveUserDay({
      rows: [
        { atribuidoSeconds: 3600, pendienteCalculadoSeconds: 600, pendienteAplicadoSeconds: 600, netoSegundos: 3000 },
        { atribuidoSeconds: 1800, pendienteCalculadoSeconds: 0, pendienteAplicadoSeconds: 0, netoSegundos: 1800 },
      ],
      sinAtribuirSeconds: 900,
      identidadSinResolver: false,
    })
    assert.equal(summary.tiempoAtribuidoSegundos, 5400)
    assert.equal(summary.pendienteCalculadoSegundos, 600)
    assert.equal(summary.pendienteAplicadoSegundos, 600)
    assert.equal(summary.netoSegundos, 4800)
    assert.equal(summary.tiempoSinAtribuirSegundos, 900)
    assert.equal(summary.estadoCalidad, "inconsistente")
    assert.deepEqual(summary.motivosCalidad, ["solape_entre_iniciativas"])
  })

  it("sin incidencias: confirmado y sin motivos", () => {
    const summary = summarizeExclusiveUserDay({
      rows: [
        { atribuidoSeconds: 3600, pendienteCalculadoSeconds: 0, pendienteAplicadoSeconds: 0, netoSegundos: 3600 },
      ],
      sinAtribuirSeconds: 0,
      identidadSinResolver: false,
    })
    assert.equal(summary.estadoCalidad, "confirmado")
    assert.deepEqual(summary.motivosCalidad, [])
  })

  it("mergeDaySegments: descarta vacíos e invertidos", () => {
    assert.deepEqual(
      mergeDaySegments([
        { start: HM(10), end: HM(10) },
        { start: HM(12), end: HM(11) },
        { start: -5, end: HM(1) },
      ]),
      [{ start: 0, end: HM(1) }],
    )
  })
})
