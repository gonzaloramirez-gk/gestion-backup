/**
 * Tracker de ausencias viva con aviso por Slack — lógica PURA de decisión y
 * copy (lib/domain/baches). El servicio (slack-gap-alerts) solo orquesta I/O
 * alrededor de estas reglas.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"

import {
  ABSENCE_SLACK_MIN_SECONDS,
  buildAbsenceFollowupMessage,
  buildClosedBacheMessage,
  buildFirstAbsenceMessage,
  formatAbsenceDuration,
  quantizeAbsenceSeconds,
  shouldAlertAbsence,
} from "@/lib/domain/baches"

describe("shouldAlertAbsence — umbral y re-aviso cada 5 min", () => {
  it("bajo 25 minutos nunca avisa", () => {
    assert.equal(shouldAlertAbsence(ABSENCE_SLACK_MIN_SECONDS - 1, 0), false)
  })

  it("exactamente 25 minutos con estado vacío → primer aviso", () => {
    assert.equal(shouldAlertAbsence(25 * 60, 0), true)
  })

  it("creció menos de 5 minutos desde el último aviso → no re-avisa", () => {
    assert.equal(shouldAlertAbsence(29 * 60, 25 * 60), false)
  })

  it("creció 5 minutos → re-avisa", () => {
    assert.equal(shouldAlertAbsence(30 * 60, 25 * 60), true)
    assert.equal(shouldAlertAbsence(35 * 60, 30 * 60), true)
  })

  it("el último aviso cuantizado a la grilla de 5 hace estable la cadencia", () => {
    // Primer aviso con 27:19 → guarda 25. Re-aviso recién con ≥ 30.
    const quantized = quantizeAbsenceSeconds(27 * 60 + 19)
    assert.equal(quantized, 25 * 60)
    assert.equal(shouldAlertAbsence(29 * 60 + 59, quantized), false)
    assert.equal(shouldAlertAbsence(30 * 60, quantized), true)
  })
})

describe("formatAbsenceDuration — copy del total", () => {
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

describe("mensajes de ausencia — primer aviso y re-aviso", () => {
  it("primer mensaje: bache de N en la tarea", () => {
    assert.equal(
      buildFirstAbsenceMessage("Juan Perez", 25 * 60, "Price Validation"),
      "Juan Perez tiene un bache de 25 minutos en Price Validation",
    )
  })

  it("re-aviso: sigue ausente con el total acumulado", () => {
    assert.equal(
      buildAbsenceFollowupMessage("Juan Perez", 30 * 60, "Price Validation"),
      "Juan Perez sigue ausente con un total de 30 minutos en Price Validation",
    )
    assert.equal(
      buildAbsenceFollowupMessage("Maria Gomez", 90 * 60, "Iniciativa RPC"),
      "Maria Gomez sigue ausente con un total de 1 h 30 min en Iniciativa RPC",
    )
  })
})

describe("mensajes de bache cerrado — copy por tipo con horario", () => {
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
