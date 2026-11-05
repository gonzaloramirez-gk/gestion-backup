/**
 * Core puro del tablero de guardias server-authoritative (migration 067).
 *
 * Cubre: place (primer-que-llega-gana), move (una sola celda por persona/día),
 * remove, toggle-onduty, clamp de índice, invariante de zona de supervisores
 * (packRows estable) y parser estricto de ops con errores en español.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"

import {
  applyGuardiasOp,
  coerceBoardPayload,
  isPlaceOccupied,
  isWeekendOver,
  isValidWeekendKey,
  packRows,
  parseBoardOp,
  weekendKeyOf,
  type BoardOp,
  type BoardPayload,
} from "@/lib/actions/guardias-board-core"
import {
  LINEUP_SLOTS,
  lineupDay,
  type LineupDayKey,
} from "@/components/feature/guardias/guardias-shared"

const SUP = (key: string | null): boolean => key === "p:sup1" || key === "p:sup2"

function emptyPayload(): BoardPayload {
  return {
    rows: Array.from({ length: LINEUP_SLOTS }, () => ({
      vie: null,
      sab: null,
      dom: null,
      lun: null,
    })),
    onDuty: [],
  }
}

/** Cuenta ocurrencias de una clave en una columna cualquiera del armado. */
function countInDay(payload: BoardPayload, day: LineupDayKey, key: string): number {
  return payload.rows.filter((row) => lineupDay(row, day) === key).length
}

describe("guardias-board-core place", () => {
  it("coloca a la persona en la fila pedida", () => {
    const result = applyGuardiasOp(emptyPayload(), {
      kind: "place",
      day: "sab",
      personKey: "p:ana",
      index: 3,
    }, SUP)
    assert.equal(result.changed, true)
    assert.equal(result.payload.rows[3]?.sab, "p:ana")
  })

  it("primer-que-llega-gana: no pisa una celda ocupada por otra persona", () => {
    let payload = emptyPayload()
    payload = applyGuardiasOp(payload, { kind: "place", day: "sab", personKey: "p:ana", index: 2 }, SUP).payload
    const result = applyGuardiasOp(payload, { kind: "place", day: "sab", personKey: "p:beto", index: 2 }, SUP)
    assert.equal(result.changed, false)
    assert.equal(result.payload.rows[2]?.sab, "p:ana")
  })

  it("place de una persona ya presente en el día es un MOVE (no duplica)", () => {
    let payload = emptyPayload()
    payload = applyGuardiasOp(payload, { kind: "place", day: "sab", personKey: "p:ana", index: 1 }, SUP).payload
    payload = applyGuardiasOp(payload, { kind: "place", day: "sab", personKey: "p:ana", index: 5 }, SUP).payload
    assert.equal(payload.rows[1]?.sab, null)
    assert.equal(payload.rows[5]?.sab, "p:ana")
    assert.equal(countInDay(payload, "sab", "p:ana"), 1)
  })

  it("clamp: índice fuera de LINEUP_SLOTS cae al primer lugar libre de la zona", () => {
    const result = applyGuardiasOp(emptyPayload(), {
      kind: "place",
      day: "dom",
      personKey: "p:ana",
      index: 999,
    }, SUP)
    assert.equal(result.changed, true)
    assert.equal(result.payload.rows[0]?.dom, "p:ana")
  })
})

describe("guardias-board-core remove / toggle", () => {
  it("remove vacía todas las celdas de la persona en ese día", () => {
    let payload = emptyPayload()
    payload = applyGuardiasOp(payload, { kind: "place", day: "sab", personKey: "p:ana", index: 0 }, SUP).payload
    payload = applyGuardiasOp(payload, { kind: "place", day: "dom", personKey: "p:ana", index: 0 }, SUP).payload
    const result = applyGuardiasOp(payload, { kind: "remove", day: "sab", personKey: "p:ana" }, SUP)
    assert.equal(result.changed, true)
    assert.equal(countInDay(result.payload, "sab", "p:ana"), 0)
    // El otro día no se toca.
    assert.equal(result.payload.rows[0]?.dom, "p:ana")
  })

  it("toggle-onduty setea/limpia por fecha|clave sin tocar celdas", () => {
    const base = applyGuardiasOp(emptyPayload(), {
      kind: "place",
      day: "sab",
      personKey: "p:sup1",
      index: 0,
    }, SUP).payload
    const on = applyGuardiasOp(base, {
      kind: "toggle-onduty",
      day: "2026-09-12",
      personKey: "p:sup1",
      on: true,
    }, SUP)
    assert.equal(on.changed, true)
    assert.ok(on.payload.onDuty.includes("2026-09-12|p:sup1"))
    assert.equal(on.payload.rows.some((row) => row.sab === "p:sup1"), true)

    const off = applyGuardiasOp(on.payload, {
      kind: "toggle-onduty",
      day: "2026-09-12",
      personKey: "p:sup1",
      on: false,
    }, SUP)
    assert.equal(off.changed, true)
    assert.equal(off.payload.onDuty.includes("2026-09-12|p:sup1"), false)
  })
})

describe("guardias-board-core unicidad y zona de supervisores", () => {
  it("normaliza duplicados de la misma persona en el mismo día", () => {
    const payload = coerceBoardPayload({
      rows: [
        { sab: "p:ana", dom: null },
        { sab: "p:ana", dom: "p:ana" },
      ],
      onDuty: [],
    })
    assert.equal(payload.rows.filter((row) => row.sab === "p:ana").length, 1)
    assert.equal(payload.rows.filter((row) => row.dom === "p:ana").length, 1)
  })

  it("packRows deja a los supervisores al final preservando el orden relativo", () => {
    const packed = packRows(
      [
        { sab: "p:sup1", dom: null },
        { sab: "p:ana", dom: null },
        { sab: null, dom: null },
        { sab: "p:beto", dom: null },
      ],
      SUP,
    )
    assert.deepEqual(
      packed.map((row) => row.sab),
      ["p:ana", null, "p:beto", "p:sup1"],
    )
  })

  it("un usuario no puede quedar por debajo de la primera fila con supervisor", () => {
    let payload = emptyPayload()
    // Supervisora primero: packRows la ancla al fondo.
    payload = applyGuardiasOp(payload, { kind: "place", day: "sab", personKey: "p:sup1", index: 0 }, SUP).payload
    const supRow = payload.rows.findIndex((row) => row.sab === "p:sup1")
    assert.equal(supRow, LINEUP_SLOTS - 1)

    // Un usuario dropeado en la zona de supervisores cae a la zona de usuarios.
    payload = applyGuardiasOp(payload, { kind: "place", day: "sab", personKey: "p:ana", index: supRow }, SUP).payload
    const userRow = payload.rows.findIndex((row) => row.sab === "p:ana")
    assert.ok(userRow < supRow)
    assert.equal(userRow, 0)
  })

  it("un supervisor nunca queda por encima de un usuario (packRows lo ancla al fondo)", () => {
    let payload = emptyPayload()
    payload = applyGuardiasOp(payload, { kind: "place", day: "sab", personKey: "p:ana", index: 0 }, SUP).payload
    payload = applyGuardiasOp(payload, { kind: "place", day: "sab", personKey: "p:sup2", index: 1 }, SUP).payload
    const userRow = payload.rows.findIndex((row) => row.sab === "p:ana")
    const supRow = payload.rows.findIndex((row) => row.sab === "p:sup2")
    assert.equal(userRow, 0)
    assert.equal(supRow, LINEUP_SLOTS - 1)
  })

  it("un supervisor dropeado en la zona de usuarios se reubica en la zona de supervisores", () => {
    let payload = emptyPayload()
    payload = applyGuardiasOp(payload, { kind: "place", day: "sab", personKey: "p:sup1", index: 0 }, SUP).payload
    payload = applyGuardiasOp(payload, { kind: "place", day: "sab", personKey: "p:ana", index: 0 }, SUP).payload
    // sup2 dropeado en la fila 0 (zona de usuarios): se reubica abajo.
    payload = applyGuardiasOp(payload, { kind: "place", day: "sab", personKey: "p:sup2", index: 0 }, SUP).payload
    const anaRow = payload.rows.findIndex((row) => row.sab === "p:ana")
    const sup2Row = payload.rows.findIndex((row) => row.sab === "p:sup2")
    assert.equal(anaRow, 0)
    assert.ok(sup2Row > anaRow)
  })
})

describe("guardias-board-core ciclo de vida semanal", () => {
  it("isWeekendOver es true solo después del domingo", () => {
    assert.equal(isWeekendOver("2026-09-11", "2026-09-13"), false) // viernes
    assert.equal(isWeekendOver("2026-09-13", "2026-09-13"), false) // domingo
    assert.equal(isWeekendOver("2026-09-14", "2026-09-13"), true) // lunes
    assert.equal(isWeekendOver("2026-09-20", "2026-09-13"), true)
  })

  it("isWeekendOver no rompe con fechas inválidas", () => {
    assert.equal(isWeekendOver("nope", "2026-09-13"), false)
    assert.equal(isWeekendOver("2026-09-14", ""), false)
    assert.equal(isWeekendOver("2026-09-14", "2026-02-30"), false)
  })

  it("weekendKeyOf / isValidWeekendKey", () => {
    assert.equal(weekendKeyOf("2026-09-12", "2026-09-13"), "2026-09-12|2026-09-13")
    assert.equal(isValidWeekendKey("2026-09-12|2026-09-13"), true)
    assert.equal(isValidWeekendKey("2026-09-12"), false)
    assert.equal(isValidWeekendKey("2026-13-40|2026-09-13"), false)
    assert.equal(isValidWeekendKey(null), false)
  })

  it("isValidWeekendKey acepta 3 partes (feriado) y sigue aceptando el legacy de 2", () => {
    assert.equal(isValidWeekendKey("2026-09-12|2026-09-13"), true) // legacy 2 partes
    assert.equal(isValidWeekendKey("2026-09-12|2026-09-13|2026-09-14"), true) // lunes feriado
    assert.equal(isValidWeekendKey("2026-09-11|2026-09-12|2026-09-13"), true) // viernes feriado
    // 4 partes = ventana multi-día (2026-11-04): válida desde que el armado
    // puede tener sáb+dom+lun+mar (antes se rechazaba su propia key).
    assert.equal(isValidWeekendKey("2026-09-11|2026-09-12|2026-09-13|2026-09-14"), true)
    assert.equal(isValidWeekendKey("2026-09-11|2026-09-12|2026-09-13|2026-09-14|2026-09-15"), true)
    assert.equal(isValidWeekendKey("2026-09-11|2026-09-12|2026-09-13|2026-09-14|2026-09-15|2026-09-16"), false)
    assert.equal(isValidWeekendKey("2026-09-12|nope|2026-09-14"), false)
  })
})

describe("guardias-board-core día extra por feriado (T6)", () => {
  it("place/remove operan sobre la columna 'vie' sin tocar sáb/dom", () => {
    let payload = emptyPayload()
    payload = applyGuardiasOp(payload, { kind: "place", day: "sab", personKey: "p:ana", index: 0 }, SUP).payload
    payload = applyGuardiasOp(payload, { kind: "place", day: "vie", personKey: "p:ana", index: 2 }, SUP).payload
    assert.equal(lineupDay(payload.rows[0], "sab"), "p:ana")
    assert.equal(lineupDay(payload.rows[2], "vie"), "p:ana")
    assert.equal(lineupDay(payload.rows[2], "sab"), null)
    assert.equal(countInDay(payload, "vie", "p:ana"), 1)

    const removed = applyGuardiasOp(payload, { kind: "remove", day: "vie", personKey: "p:ana" }, SUP)
    assert.equal(removed.changed, true)
    assert.equal(countInDay(removed.payload, "vie", "p:ana"), 0)
    assert.equal(lineupDay(removed.payload.rows[0], "sab"), "p:ana")
  })

  it("place/remove operan sobre la columna 'lun'", () => {
    let payload = emptyPayload()
    payload = applyGuardiasOp(payload, { kind: "place", day: "lun", personKey: "p:beto", index: 1 }, SUP).payload
    assert.equal(lineupDay(payload.rows[1], "lun"), "p:beto")
    const removed = applyGuardiasOp(payload, { kind: "remove", day: "lun", personKey: "p:beto" }, SUP)
    assert.equal(removed.changed, true)
    assert.equal(countInDay(removed.payload, "lun", "p:beto"), 0)
  })

  it("normalize materializa vie/lun y mantiene cargable el payload legacy {sab,dom}", () => {
    const coerced = coerceBoardPayload({
      rows: [{ sab: "p:ana", dom: "p:beto" }],
      onDuty: [],
    })
    assert.equal(lineupDay(coerced.rows[0], "sab"), "p:ana")
    assert.equal(lineupDay(coerced.rows[0], "dom"), "p:beto")
    assert.equal(lineupDay(coerced.rows[0], "vie"), null)
    assert.equal(lineupDay(coerced.rows[0], "lun"), null)
    // Sigue rellenando a LINEUP_SLOTS con las cuatro columnas nulas.
    assert.equal(coerced.rows.length, LINEUP_SLOTS)
    assert.equal(lineupDay(coerced.rows[LINEUP_SLOTS - 1], "vie"), null)
  })

  it("coerce conserva el día extra serializado", () => {
    const coerced = coerceBoardPayload({
      rows: [{ vie: "p:ana", sab: null, dom: null, lun: "p:beto" }],
      onDuty: [],
    })
    assert.equal(lineupDay(coerced.rows[0], "vie"), "p:ana")
    assert.equal(lineupDay(coerced.rows[0], "lun"), "p:beto")
  })

  it("mismo op stream → mismo payload (determinismo con día extra)", () => {
    const ops: BoardOp[] = [
      { kind: "place", day: "vie", personKey: "p:ana", index: 0 },
      { kind: "place", day: "sab", personKey: "p:ana", index: 0 },
      { kind: "place", day: "lun", personKey: "p:beto", index: 1 },
      { kind: "remove", day: "sab", personKey: "p:ana" },
    ]
    let a = emptyPayload()
    let b = emptyPayload()
    for (const op of ops) {
      a = applyGuardiasOp(a, op, SUP).payload
      b = applyGuardiasOp(b, op, SUP).payload
    }
    assert.equal(JSON.stringify(a), JSON.stringify(b))
    assert.equal(lineupDay(a.rows[0], "vie"), "p:ana")
    assert.equal(lineupDay(a.rows[1], "lun"), "p:beto")
  })
})

describe("guardias-board-core isPlaceOccupied", () => {
  it("marca occupied cuando la fila pedida quedó en manos de otra persona", () => {
    const payload = coerceBoardPayload({
      rows: [{ sab: "p:ana", dom: null }],
      onDuty: [],
    })
    assert.equal(
      isPlaceOccupied(payload, { kind: "place", day: "sab", personKey: "p:beto", index: 0 }),
      true,
    )
  })

  it("no marca cuando la persona SÍ quedó en la fila pedida", () => {
    const payload = coerceBoardPayload({
      rows: [{ sab: "p:ana", dom: null }],
      onDuty: [],
    })
    assert.equal(
      isPlaceOccupied(payload, { kind: "place", day: "sab", personKey: "p:ana", index: 0 }),
      false,
    )
  })

  it("no marca celda vacía ni índice fuera de [0, LINEUP_SLOTS)", () => {
    const payload = coerceBoardPayload({
      rows: [{ sab: null, dom: null }],
      onDuty: [],
    })
    assert.equal(
      isPlaceOccupied(payload, { kind: "place", day: "sab", personKey: "p:ana", index: 0 }),
      false,
    )
    assert.equal(
      isPlaceOccupied(payload, { kind: "place", day: "sab", personKey: "p:ana", index: 999 }),
      false,
    )
  })

  it("ignora ops que no son place", () => {
    const payload = coerceBoardPayload({
      rows: [{ sab: "p:ana", dom: null }],
      onDuty: [],
    })
    assert.equal(
      isPlaceOccupied(payload, { kind: "remove", day: "sab", personKey: "p:beto" }),
      false,
    )
  })
})

describe("guardias-board-core parseBoardOp", () => {
  it("acepta ops válidas", () => {
    assert.deepEqual(parseBoardOp({ kind: "place", day: "sab", personKey: "p:ana", index: 1 }), {
      kind: "place",
      day: "sab",
      personKey: "p:ana",
      index: 1,
    })
    assert.deepEqual(parseBoardOp({ kind: "remove", day: "dom", personKey: "p:ana" }), {
      kind: "remove",
      day: "dom",
      personKey: "p:ana",
    })
    assert.deepEqual(parseBoardOp({ kind: "place", day: "vie", personKey: "p:ana", index: 0 }), {
      kind: "place",
      day: "vie",
      personKey: "p:ana",
      index: 0,
    })
    assert.deepEqual(parseBoardOp({ kind: "remove", day: "lun", personKey: "p:ana" }), {
      kind: "remove",
      day: "lun",
      personKey: "p:ana",
    })
    assert.deepEqual(
      parseBoardOp({ kind: "toggle-onduty", day: "2026-09-12", personKey: "p:ana", on: true }),
      { kind: "toggle-onduty", day: "2026-09-12", personKey: "p:ana", on: true },
    )
  })

  it("rechaza ops inválidas con error en español", () => {
    assert.throws(() => parseBoardOp(null), /Operación inválida/)
    assert.throws(() => parseBoardOp({ kind: "nope" }), /Operación desconocida/)
    assert.throws(() => parseBoardOp({ kind: "place", day: "sab", index: 1 }), /Falta la persona/)
    assert.throws(
      () => parseBoardOp({ kind: "place", day: "lunes", personKey: "p:ana", index: 1 }),
      /Día inválido/,
    )
    assert.throws(
      () => parseBoardOp({ kind: "place", day: "sab", personKey: "p:ana", index: -2 }),
      /Posición inválida/,
    )
    assert.throws(
      () => parseBoardOp({ kind: "toggle-onduty", day: "12/09", personKey: "p:ana", on: true }),
      /Día inválido/,
    )
    assert.throws(
      () => parseBoardOp({ kind: "toggle-onduty", day: "2026-09-12", personKey: "p:ana", on: "sí" }),
      /Estado de guardia inválido/,
    )
  })
})


it("same person may cover Saturday, Sunday and holiday Monday but never twice within one day", () => {
  let payload = emptyPayload()
  for (const day of ["sab", "dom", "lun"] as const) {
    payload = applyGuardiasOp(payload, { kind: "place", day, personKey: "p:ana", index: 0 }, SUP).payload
    payload = applyGuardiasOp(payload, { kind: "place", day, personKey: "p:ana", index: 3 }, SUP).payload
  }
  for (const day of ["sab", "dom", "lun"] as const) assert.equal(countInDay(payload, day, "p:ana"), 1)
})

describe("ventana de 4 días: la columna mar sobrevive el server", () => {
  it("applyGuardiasOp coloca en `mar` y normalize lo conserva", () => {
    const result = applyGuardiasOp(emptyPayload(), {
      kind: "place",
      day: "mar",
      personKey: "p:ana",
      index: 2,
    }, SUP)
    assert.equal(result.changed, true)
    assert.equal(lineupDay(result.payload.rows[2]!, "mar"), "p:ana")
  })

  it("coerceBoardPayload no pierde `mar` (antes lo descartaba al normalizar)", () => {
    const coerced = coerceBoardPayload({
      rows: [{ vie: null, sab: null, dom: null, lun: null, mar: "p:ana" }],
      onDuty: [],
    })
    assert.equal(lineupDay(coerced.rows[0]!, "mar"), "p:ana")
  })
})