/**
 * Copy de baches por Slack — lógica PURA (lib/domain/baches).
 * Los mensajes de ausencia viva ("sigue ausente") se retiraron (spec
 * 2026-09): el modelo de datos no permite medir inactividad en tiempo real,
 * solo baches CERRADOS que llegan con el sync.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"

import { buildClosedBacheMessage, formatAbsenceDuration } from "@/lib/domain/baches"

describe("formatAbsenceDuration — duración del copy", () => {
  it("menos de una hora → minutos", () => {
    assert.equal(formatAbsenceDuration(25 * 60), "25 minutos")
    assert.equal(formatAbsenceDuration(59 * 60), "59 minutos")
  })

  it("una hora o más → horas + minutos con padding", () => {
    assert.equal(formatAbsenceDuration(90 * 60), "1 h 30 min")
    assert.equal(formatAbsenceDuration(65 * 60), "1 h 05 min")
    assert.equal(formatAbsenceDuration(120 * 60), "2 h")
  })
})

describe("buildClosedBacheMessage — copy por tipo con horario", () => {
  it("intra-tarea: 'en una misma tarea' con hora de inicio y fin", () => {
    assert.equal(
      buildClosedBacheMessage("Juan Perez", 45 * 60, "Price Validation", "10:00", "10:45", "intra"),
      "Juan Perez tuvo un bache de 45 minutos en una misma tarea, en Price Validation (de 10:00 a 10:45)",
    )
  })

  it("entre tareas: 'entre tareas' con hora de inicio y fin", () => {
    assert.equal(
      buildClosedBacheMessage("Maria Gomez", 45 * 60, "Price Validation", "10:05", "10:50", "inter"),
      "Maria Gomez tuvo un bache de 45 minutos entre tareas, en Price Validation (de 10:05 a 10:50)",
    )
  })
})
